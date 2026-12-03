/**
 * Transcription the person brings themselves (Settings → Transcription): Deepgram's streaming WebSocket or any
 * OpenAI-compatible STT service (POST /v1/audio/transcriptions, e.g. Groq's whisper-large-v3), standing in for the
 * local whisper in the same pipeline (asr/index.ts hands them the chunks, the lines land in the same store, and
 * callNames keeps naming the speakers). A stream that errors mid-call hands the rest of the meeting to the local
 * whisper — what was transcribed already stays.
 */
import type { Settings } from '../settings'
import { openSealed } from '../summaryProvider'
import { wavBytes, type Line, type Transcribe } from './transcribe'
import type { Chunk } from './chunker'

/** what Settings saved: a working remote transcription setup, or nothing (local whisper as before) */
export type RemoteAsrConfig =
  | { provider: 'deepgram'; apiKey: string; model: string; language?: () => string | undefined }
  | { provider: 'openai'; baseUrl: string; apiKey: string; model: string; language?: () => string | undefined }

/** Settings → Transcription picked a remote provider (a mode, not a working setup) */
export const transcriptionRemoteChosen = (s: Settings): boolean => s.transcriptionProvider !== undefined && s.transcriptionProvider !== 'local'

/** the remote transcription provider as a working setup, or undefined: local whisper (a half-configured service falls back to it) */
export function transcriptionRemoteConfig(s: Settings): RemoteAsrConfig | undefined {
  if (s.transcriptionProvider !== 'deepgram' && s.transcriptionProvider !== 'openai') return undefined
  const apiKey = s.transcriptionKey ? openSealed(s.transcriptionKey) : ''
  const model = s.transcriptionModel?.trim() || 'nova-3'
  const baseUrl = s.transcriptionBaseUrl?.trim() ?? ''
  if (!apiKey || (s.transcriptionProvider === 'openai' && !baseUrl)) return undefined
  return s.transcriptionProvider === 'deepgram'
    ? { provider: 'deepgram', apiKey, model }
    : { provider: 'openai', baseUrl, apiKey, model }
}

/** the socket the Deepgram stream speaks over, so tests can stand one in */
export type SocketLike = {
  send(data: string | ArrayBuffer | Buffer): void
  close(): void
  onopen: ((e: unknown) => void) | null
  onmessage: ((e: { data: unknown }) => void) | null
  onerror: ((e: unknown) => void) | null
  onclose: ((e: unknown) => void) | null
}
export type RemoteDeps = { socket?: (url: string, protocols: string[]) => SocketLike; fetch?: typeof fetch; wait?: (ms: number) => Promise<void> }

/** the socket's own words (its URL's key never belongs in a log) */
const saidUrl = (url: string): string => url.replace(/([?&])token=[^&]+/gi, '$1token=…')

/** the raw 16 kHz 16-bit PCM a chunk holds, as bytes for the wire */
const pcmBytes = (samples: Float32Array): Buffer => {
  const b = Buffer.alloc(samples.length * 2)
  for (let i = 0; i < samples.length; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * (samples[i] < 0 ? 32768 : 32767)), i * 2)
  return b
}

/**
 * One track's Deepgram stream. The pipeline was made for whisper, which reads chunks on their own: a partial is the
 * whole open chunk again every 0.8 s, and the silence between chunks is never sent. A stream is one continuous clock,
 * so only audio not sent before goes out, and each stretch sent is remembered (stream clock → meeting time) to put
 * Deepgram's answers back on meeting time. A final asks Deepgram to Finalize, so its words come back at once.
 */
class DeepgramStream {
  finals: Array<{ startMs: number; endMs: number; text: string }> = []
  interim: { startMs: number; endMs: number; text: string } | undefined
  failed: unknown
  private ws: SocketLike
  /** audio cut before the socket opened: a CONNECTING socket throws on send, so it waits here */
  private pending: Array<Buffer | string> = []
  private open = false
  private keepAlive: ReturnType<typeof setInterval> | undefined
  /** each stretch sent: where it sits on the stream's clock and on meeting time (ms) */
  private sent: Array<{ streamMs: number; meetingMs: number; ms: number }> = []
  private streamMs = 0
  /** meeting time up to which this track's audio has gone out: never send the same audio twice */
  private sentUntil = -Infinity
  /** how many Finalize answers came back */
  private flushes = 0
  private heardOnce = false
  /** when Deepgram last said anything (ms): a quiet stream with no interim pending has nothing more to give */
  private lastSaid = 0
  private log: (kind: 'info' | 'warn', message: string) => void
  constructor(url: string, protocols: string[], socket: (url: string, protocols: string[]) => SocketLike, log: (kind: 'info' | 'warn', message: string) => void) {
    this.log = log
    this.ws = socket(url, protocols)
    this.ws.onopen = () => {
      this.open = true
      for (const b of this.pending.splice(0)) this.ws.send(b)
      // Deepgram ends a stream after about 10 s without audio: a quiet stretch of the call must not end it
      this.keepAlive = setInterval(() => { try { this.ws.send(JSON.stringify({ type: 'KeepAlive' })) } catch { /* closing */ } }, 5000)
      log('info', `Deepgram's stream opened (${saidUrl(url)})`)
    }
    this.ws.onmessage = (e) => this.onMessage(e.data)
    this.ws.onerror = (e) => { this.failed ??= e; log('warn', `Deepgram's stream failed (${saidUrl(url)})`) }
    this.ws.onclose = (e) => {
      const c = e as { code?: number; reason?: string } | undefined
      this.failed ??= new Error(`Deepgram closed the stream${c?.code ? ` (${c.code}${c.reason ? ` ${c.reason}` : ''})` : ''}`)
      log('warn', `Deepgram's stream closed${c?.code ? ` (${c.code}${c.reason ? ` ${c.reason}` : ''})` : ''}`)
      this.clear()
    }
  }
  private clear() { if (this.keepAlive) clearInterval(this.keepAlive); this.keepAlive = undefined }
  private send(b: Buffer | string) { if (this.open) this.ws.send(b); else this.pending.push(b) }
  /** a moment on the stream's clock (s) on meeting time (ms) */
  private toMeeting(sec: number): number {
    const ms = sec * 1000
    for (let i = this.sent.length - 1; i >= 0; i--) {
      const s = this.sent[i]
      if (ms >= s.streamMs) return Math.round(s.meetingMs + Math.min(ms - s.streamMs, s.ms))
    }
    return Math.round(this.sent[0]?.meetingMs ?? 0)
  }
  /** the part of a chunk not sent before goes out, remembered on both clocks */
  private feed(chunk: Chunk) {
    const endMs = chunk.startMs + chunk.samples.length / 16
    if (endMs <= this.sentUntil) return
    const from = Math.max(chunk.startMs, this.sentUntil)
    const samples = chunk.samples.subarray(Math.round((from - chunk.startMs) * 16))
    if (!samples.length) return
    const ms = samples.length / 16
    this.sent.push({ streamMs: this.streamMs, meetingMs: from, ms })
    this.streamMs += ms
    this.sentUntil = endMs
    this.send(pcmBytes(samples))
  }
  private onMessage(data: unknown) {
    // a Results message: { type: 'Results', start, duration, is_final, from_finalize?, channel: { alternatives: [{ transcript }] } }
    let said: { type?: string; is_final?: boolean; from_finalize?: boolean; start?: number; duration?: number; channel?: { alternatives?: Array<{ transcript?: string }> } }
    try { said = JSON.parse(data instanceof Buffer ? data.toString() : String(data)) } catch { return }
    if (said.type !== undefined && said.type !== 'Results') return
    this.lastSaid = Date.now()
    if (said.from_finalize) this.flushes++
    const text = said.channel?.alternatives?.[0]?.transcript
    if (typeof said.start !== 'number' || typeof said.duration !== 'number' || !text?.trim()) return
    if (!this.heardOnce) { this.heardOnce = true; this.log('info', "Deepgram's first words came back") }
    const startMs = this.toMeeting(said.start), endMs = this.toMeeting(said.start + said.duration)
    if (said.is_final) { this.finals.push({ startMs, endMs, text }); this.interim = undefined }
    else this.interim = { startMs, endMs, text }
  }
  /**
   * A chunk's new audio goes out. A partial gives what is heard so far (finals not yet claimed and the interim);
   * a final asks Deepgram to Finalize and claims every final up to the chunk's end, so no words are lost.
   */
  async push(chunk: Chunk, o: { partial?: boolean } | undefined, wait: (ms: number) => Promise<void>): Promise<Line[]> {
    if (this.failed) throw this.failed
    this.feed(chunk)
    const endMs = chunk.startMs + Math.round(chunk.samples.length / 16)
    const line = (l: { startMs: number; endMs: number; text: string }): Line => ({ track: chunk.track, startMs: l.startMs, endMs: l.endMs, text: l.text })
    if (o?.partial) {
      for (const t0 = Date.now(); Date.now() - t0 < 600;) { await wait(40); if (this.failed) throw this.failed; if (this.interim) break }
      const heard = this.finals.filter(l => l.endMs > chunk.startMs && l.startMs < endMs).map(line)
      if (this.interim && this.interim.endMs > chunk.startMs) heard.push(line(this.interim))
      return heard
    }
    const target = this.flushes + 1
    this.send(JSON.stringify({ type: 'Finalize' }))
    // Finalize answers within a few hundred ms. When Deepgram's own endpointing already closed the words at the pause,
    // nothing is left to finalize and no answer comes: stop once the stream has gone quiet with no interim pending,
    // or every final waits the whole limit and the lines pile up behind each other.
    for (const t0 = Date.now(); Date.now() - t0 < 2500;) {
      await wait(40)
      if (this.failed) throw this.failed
      if (this.flushes >= target) break
      const quiet = Date.now() - Math.max(this.lastSaid, t0) >= 350
      if (quiet && !this.interim) break
    }
    const mine = this.finals.filter(l => l.startMs < endMs)
    this.finals = this.finals.filter(l => l.startMs >= endMs)
    if (this.interim && this.interim.startMs < endMs) this.interim = undefined
    return mine.map(line)
  }
  stop() {
    this.clear()
    // CloseStream lets Deepgram send its last finals before the socket goes
    try { if (this.open) this.ws.send(JSON.stringify({ type: 'CloseStream' })) } catch { /* already gone */ }
    try { this.ws.close() } catch { /* it was already gone */ }
  }
}

/**
 * Deepgram's streaming transcription: one WebSocket per track (wss://api.deepgram.com/v1/listen), nova-3 with
 * smart_format, the spoken setting's language pinned or auto multi-language, fed each chunk as the chunker cuts it.
 * Interims are the partial readings; finals become the lines, on the same meeting time the whisper path uses.
 */
export function createDeepgramTranscribe(config: { apiKey: string; model?: string; language?: () => string | undefined }, deps: RemoteDeps = {}, log: (kind: 'info' | 'warn', message: string) => void = () => {}): { read: Transcribe; stop(): void } {
  const wait = deps.wait ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))
  const model = config.model?.trim() || 'nova-3'
  const streams = new Map<string, DeepgramStream>()
  // Node's WebSocket cannot set headers: Deepgram takes the key as the 'token' subprotocol (never in the URL).
  // No pinned language means the spoken setting is automatic: nova's multi-language mode, not Deepgram's English default.
  const url = (language?: string) => `wss://api.deepgram.com/v1/listen?encoding=linear16&sample_rate=16000&channels=1&smart_format=true&interim_results=true&model=${encodeURIComponent(model)}&language=${encodeURIComponent(language || 'multi')}`
  const read: Transcribe = async (chunk, o) => {
    let stream = streams.get(chunk.track)
    if (!stream || stream.failed) {
      stream = new DeepgramStream(url(config.language?.()), ['token', config.apiKey], deps.socket ?? ((u, p) => new WebSocket(u, p) as unknown as SocketLike), log)
      streams.set(chunk.track, stream)
    }
    return stream.push(chunk, o, wait)
  }
  return { read, stop: () => { for (const s of streams.values()) s.stop(); streams.clear() } }
}

/**
 * An OpenAI-compatible STT service (Settings → Transcription): each chunk goes out as a wav, POST {base}/v1/audio/
 * transcriptions with the model the person named (e.g. Groq's whisper-large-v3). Not streaming: a chunk is read in
 * full before its line comes back.
 */
export function createOpenaiSttTranscribe(config: { baseUrl: string; apiKey: string; model: string; language?: () => string | undefined }, deps: RemoteDeps = {}): { read: Transcribe; stop(): void } {
  const fetchImpl = deps.fetch ?? fetch
  const base = config.baseUrl.trim().replace(/\/+$/, '').replace(/\/audio\/transcriptions$/, '')
  const endpoint = /\/v\d+$/.test(base) ? `${base}/audio/transcriptions` : `${base}/v1/audio/transcriptions`
  const read: Transcribe = async (chunk, o) => {
    // a partial is the whole open chunk again every 0.8 s: posting each would be slow and billed, so only finals go
    if (o?.partial) return []
    const form = new FormData()
    form.append('file', new Blob([wavBytes(new Float32Array(chunk.samples)) as unknown as BlobPart], { type: 'audio/wav' }), 'audio.wav')
    form.append('model', config.model)
    const language = config.language?.()
    if (language) form.append('language', language)
    const res = await fetchImpl(endpoint, { method: 'POST', headers: { authorization: `Bearer ${config.apiKey}` }, body: form })
    if (!res.ok) throw new Error(`${new URL(endpoint).host} answered ${res.status}`)
    const j = await res.json() as { text?: string }
    const endMs = chunk.startMs + Math.round(chunk.samples.length / 16)
    return j.text?.trim() ? [{ track: chunk.track, startMs: chunk.startMs, endMs, text: j.text }] : []
  }
  return { read, stop: () => {} }
}

/** the remote provider Settings asked for, as one reader */
export function createRemoteTranscribe(config: RemoteAsrConfig, deps: RemoteDeps = {}, log: (kind: 'info' | 'warn', message: string) => void = () => {}): { read: Transcribe; stop(): void } {
  return config.provider === 'deepgram'
    ? createDeepgramTranscribe(config, deps, log)
    : createOpenaiSttTranscribe(config, deps)
}

/**
 * The remote reader with the local whisper standing by: a remote stream that errors mid-call hands the rest of the
 * meeting to whisper, which reads the same chunks from where it takes over (the lines already saved stay saved).
 */
export function withLocalFallback(remote: Transcribe, local: Transcribe | undefined, o: { log?: (message: string) => void } = {}): Transcribe {
  let fellBack = false
  return async (chunk, opts) => {
    if (fellBack) return local ? local(chunk, opts) : Promise.resolve([])
    try { return await remote(chunk, opts) }
    catch (e) {
      fellBack = true
      const why = e instanceof Error ? e.message : String(e)
      o.log?.(why)
      console.warn(`ASR the remote transcription service failed (${why}): local whisper takes over for the rest of this meeting`)
      return local ? local(chunk, opts) : []
    }
  }
}