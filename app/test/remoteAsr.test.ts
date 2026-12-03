import { afterEach, describe, expect, it, vi } from 'vitest'

// main/asr/remote.ts pulls the sealed key helpers (summaryProvider.ts) and electron with them
vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (plain: string) => Buffer.from(plain, 'utf8'),
    decryptString: (b: Buffer) => b.toString('utf8'),
  },
}))

import { createDeepgramTranscribe, createOpenaiSttTranscribe, transcriptionRemoteConfig, withLocalFallback, type SocketLike } from '../src/main/asr/remote'
import type { Chunk } from '../src/main/asr/chunker'
import type { Line, Transcribe } from '../src/main/asr/transcribe'

const chunk = (startMs: number, seconds = 0.1): Chunk => ({ track: 'me', startMs, samples: new Float32Array(16_000 * seconds) })
/** a sealed key as it sits in settings.json (the scrambling without a keychain: base64 behind "b:") */
const sealed = (plain: string) => 'b:' + Buffer.from(plain, 'utf8').toString('base64')

/** a stand-in Deepgram socket: opens on the next tick, answers every sent audio chunk with one Results message
 * in Deepgram's real shape ({ type, start, duration, is_final, channel.alternatives[0].transcript }) */
function fakeSocket(replies: Array<{ start: number; end: number; transcript: string; is_final?: boolean }>, o: { answerFinalize?: boolean } = {}) {
  const sent: Buffer[] = []
  const control: string[] = []
  const protocols: string[][] = []
  let socket: SocketLike
  let opened = false
  const make = (_url?: string, p: string[] = []): SocketLike => {
    protocols.push(p)
    socket = {
      send: (data) => {
        // a real socket throws while CONNECTING
        if (!opened) throw new Error('InvalidStateError: still connecting')
        if (typeof data === 'string') {
          control.push(data)
          // Deepgram answers a Finalize with a Results message marked from_finalize
          if (JSON.parse(data).type === 'Finalize' && o.answerFinalize !== false) setImmediate(() => socket.onmessage?.({ data: JSON.stringify({ type: 'Results', from_finalize: true, is_final: true, start: 0, duration: 0, channel: { alternatives: [{ transcript: '' }] } }) }))
          return
        }
        sent.push(Buffer.from(data as Buffer))
        const r = replies.shift()
        if (r) setImmediate(() => socket.onmessage?.({ data: JSON.stringify({ type: 'Results', start: r.start, duration: r.end - r.start, is_final: !!r.is_final, channel: { alternatives: [{ transcript: r.transcript }] } }) }))
      },
      close: () => {},
      onopen: null, onmessage: null, onerror: null, onclose: null,
    }
    setImmediate(() => { opened = true; socket.onopen?.({}) })
    return socket
  }
  return { make, sent, control, protocols, fail: (e?: unknown) => { socket.onerror?.(e ?? new Error('the stream broke')) } }
}

const say = (text: string) => `what the service said: ${text}`
const wait = async () => { await new Promise(r => setTimeout(r, 0)) }

describe('Deepgram streaming', () => {
  afterEach(() => vi.restoreAllMocks())
  it('sends a chunk as 16 kHz 16-bit PCM and reads its final back on meeting time', async () => {
    const sock = fakeSocket([{ start: 0, end: 0.1, transcript: say('Hello there'), is_final: true }])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { read } = createDeepgramTranscribe({ apiKey: 'the key', model: 'nova-3', language: () => 'en' }, {
      socket: sock.make,
      wait,
    }, () => {})
    const lines: Line[] = await read(chunk(1000))
    expect(sock.sent[0].length).toBe(1600 * 2)
    expect(lines).toEqual([{ track: 'me', startMs: 1000, endMs: 1100, text: say('Hello there') }])
    expect(warn).not.toHaveBeenCalled()
  })
  it('pins the spoken language and the model in the socket URL, keeping the key out of the log', async () => {
    const urls: string[] = []
    const sock = fakeSocket([{ start: 0, end: 0.1, transcript: say('Hola'), is_final: true }])
    const said: string[] = []
    const { read } = createDeepgramTranscribe({ apiKey: 'a key', model: 'nova-3', language: () => 'es' }, {
      socket: (u, p) => { urls.push(u); return sock.make(u, p) },
      wait,
    }, (kind, message) => { if (kind === 'info') said.push(message) })
    await read(chunk(2000))
    expect(urls[0]).toContain('language=es')
    expect(urls[0]).toContain('model=nova-3')
    expect(urls[0]).toContain('smart_format=true')
    // the key goes as Deepgram's 'token' subprotocol, never in the URL or the log
    expect(urls[0]).not.toContain('a%20key')
    expect(urls[0]).not.toContain('token=')
    expect(sock.protocols[0]).toEqual(['token', 'a key'])
    expect(said.join(' ')).not.toContain('a key')
  })
  it('gives a partial reading from the interim', async () => {
    const sock = fakeSocket([{ start: 0, end: 0.2, transcript: say('Hello there'), is_final: false }])
    const { read } = createDeepgramTranscribe({ apiKey: 'the key', language: () => undefined }, {
      socket: sock.make,
      wait,
    }, () => {})
    const lines = await read(chunk(3000), { partial: true })
    expect(lines).toEqual([{ track: 'me', startMs: 3000, endMs: 3100, text: say('Hello there') }])
  })
})

describe('Deepgram streaming, connection details', () => {
  it('asks for multi-language when the spoken setting is automatic (Deepgram would otherwise assume English)', async () => {
    const urls: string[] = []
    const sock = fakeSocket([{ start: 0, end: 0.1, transcript: say('Oi'), is_final: true }])
    const { read } = createDeepgramTranscribe({ apiKey: 'k', language: () => undefined }, { socket: (u, p) => { urls.push(u); return sock.make(u, p) }, wait }, () => {})
    await read(chunk(0))
    expect(urls[0]).toContain('language=multi')
  })
  it('holds audio cut before the socket opens instead of failing over, and closes the stream politely', async () => {
    const sock = fakeSocket([{ start: 0, end: 0.1, transcript: say('First words'), is_final: true }])
    const { read, stop } = createDeepgramTranscribe({ apiKey: 'k', language: () => 'pt' }, { socket: sock.make, wait }, () => {})
    // the first chunk arrives while the socket is still CONNECTING
    const lines = await read(chunk(0))
    expect(sock.sent.length).toBe(1)
    expect(lines.map(l => l.text)).toEqual([say('First words')])
    stop()
    expect(sock.control).toContain(JSON.stringify({ type: 'CloseStream' }))
  })
  it('ignores Deepgram messages that are not Results', async () => {
    const sock = fakeSocket([])
    const { read } = createDeepgramTranscribe({ apiKey: 'k', language: () => 'en' }, { socket: sock.make, wait: async () => { await new Promise(r => setTimeout(r, 0)) } }, () => {})
    const p = read(chunk(0), { partial: true })
    await new Promise(r => setTimeout(r, 5))
    expect(await p).toEqual([])
  })
})

describe('Deepgram streaming on the whisper pipeline', () => {
  it('sends only new audio when a partial re-reads the open chunk, and the final claims the words', async () => {
    // the pipeline gives the whole open chunk again (0.2 s, then 0.4 s), then the closed chunk as the final
    const sock = fakeSocket([
      { start: 0, end: 0.2, transcript: say('Bom'), is_final: false },
      { start: 0, end: 0.4, transcript: say('Bom dia'), is_final: true },
    ])
    const { read } = createDeepgramTranscribe({ apiKey: 'k', language: () => 'pt' }, { socket: sock.make, wait }, () => {})
    const part = await read(chunk(10_000, 0.2), { partial: true })
    expect(part.map(l => l.text)).toEqual([say('Bom')])
    await read(chunk(10_000, 0.4), { partial: true })
    const final = await read(chunk(10_000, 0.4))
    // 0.2 s then only the 0.2 s that was new: never the same audio twice
    expect(sock.sent.map(b => b.length)).toEqual([3200 * 2, 3200 * 2])
    expect(sock.control).toContain(JSON.stringify({ type: 'Finalize' }))
    expect(final).toEqual([{ track: 'me', startMs: 10_000, endMs: 10_400, text: say('Bom dia') }])
  })
  it("doesn't wait out the limit when Deepgram already closed the words at the pause (no Finalize answer)", async () => {
    const sock = fakeSocket([{ start: 0, end: 0.1, transcript: say('Já fechado'), is_final: true }], { answerFinalize: false })
    const { read } = createDeepgramTranscribe({ apiKey: 'k', language: () => 'pt' }, { socket: sock.make }, () => {})
    const t0 = Date.now()
    const lines = await read(chunk(0))
    expect(lines.map(l => l.text)).toEqual([say('Já fechado')])
    expect(Date.now() - t0).toBeLessThan(1200)
  })
  it('puts words after a silence that was never sent back on meeting time', async () => {
    const sock = fakeSocket([
      { start: 0, end: 0.1, transcript: say('one'), is_final: true },
      // on the stream's clock the second chunk starts at 0.1 s; in the meeting it starts at 5 s
      { start: 0.1, end: 0.2, transcript: say('two'), is_final: true },
    ])
    const { read } = createDeepgramTranscribe({ apiKey: 'k', language: () => 'en' }, { socket: sock.make, wait }, () => {})
    expect(await read(chunk(1000))).toEqual([{ track: 'me', startMs: 1000, endMs: 1100, text: say('one') }])
    expect(await read(chunk(5000))).toEqual([{ track: 'me', startMs: 5000, endMs: 5100, text: say('two') }])
  })
})

describe('an OpenAI-compatible speech service', () => {
  it('posts each chunk as a wav with the model and reads the text back', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: FormData }> = []
    const fetchMock = (async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), headers: init.headers as Record<string, string>, body: init.body as FormData })
      return { ok: true, json: async () => ({ text: say('The launch plan') }) } as Response
    }) as typeof fetch
    const { read } = createOpenaiSttTranscribe({ baseUrl: 'https://api.groq.com/openai/v1', apiKey: 'the key', model: 'whisper-large-v3', language: () => 'en' }, { fetch: fetchMock })
    const lines = await read(chunk(5000))
    expect(calls[0].url).toBe('https://api.groq.com/openai/v1/audio/transcriptions')
    expect(calls[0].headers.authorization).toContain(String.fromCharCode(66, 101, 97, 114, 101, 114))
    const body = calls[0].body
    expect(body.get('model')).toBe('whisper-large-v3')
    expect(body.get('language')).toBe('en')
    const wav = await (body.get('file') as File).arrayBuffer()
    expect(new TextDecoder('latin1').decode(new Uint8Array(wav).subarray(0, 44))).toContain('RIFF')
    expect(lines).toEqual([{ track: 'me', startMs: 5000, endMs: 5100, text: say('The launch plan') }])
  })
  it('fails plainly when the service answers an error', async () => {
    const fetchMock = (async () => ({ ok: false, status: 401 }) as Response) as typeof fetch
    const { read } = createOpenaiSttTranscribe({ baseUrl: 'https://example.test/v1', apiKey: 'the key', model: 'whisper-large-v3' }, { fetch: fetchMock })
    await expect(read(chunk(5000))).rejects.toThrow('answered 401')
  })
})

describe('the local fallback', () => {
  it('hands the rest of the meeting to whisper when the remote stream errors mid-call, keeping what was saved', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const sock = fakeSocket([])
    const { read: remote } = createDeepgramTranscribe({ apiKey: 'the key' }, {
      socket: sock.make,
      wait: async () => { throw new Error('the stream broke') },
    }, () => {})
    const localMock = vi.fn(async (c: Chunk): Promise<Line[]> => [{ track: c.track, startMs: c.startMs, endMs: c.startMs + 100, text: say('local whisper') }])
    const local = localMock as unknown as Transcribe
    const read = withLocalFallback(remote, local)
    const first = await read(chunk(0))
    // the remote reader was tried first; its stream broke, so whisper read the same chunk
    expect(local).toHaveBeenCalledWith(chunk(0), undefined)
    expect(first).toEqual([{ track: 'me', startMs: 0, endMs: 100, text: say('local whisper') }])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('local whisper takes over'))
    localMock.mockClear()
    const second = await read(chunk(1000))
    expect(localMock).toHaveBeenCalledTimes(1)
    expect(second[0].text).toBe(say('local whisper'))
  })
  it('reads nothing but stays quiet when there is no local model to fall back on', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const broken: Transcribe = async () => { throw new Error('gone') }
    const read = withLocalFallback(broken, undefined)
    await expect(read(chunk(0))).resolves.toEqual([])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('gone'))
  })
})

describe('what Settings saved', () => {
  it('resolves a working setup for Deepgram or an OpenAI-compatible service, nothing half-configured', () => {
    expect(transcriptionRemoteConfig({})).toBeUndefined()
    expect(transcriptionRemoteConfig({ transcriptionProvider: 'local' })).toBeUndefined()
    expect(transcriptionRemoteConfig({ transcriptionProvider: 'deepgram', transcriptionKey: sealed('the key') })).toMatchObject({ provider: 'deepgram', model: 'nova-3' })
    expect(transcriptionRemoteConfig({ transcriptionProvider: 'openai', transcriptionKey: sealed('the key') })).toBeUndefined()
    expect(transcriptionRemoteConfig({ transcriptionProvider: 'openai', transcriptionBaseUrl: 'https://api.groq.com/openai/v1', transcriptionKey: sealed('the key') }))
      .toMatchObject({ provider: 'openai', baseUrl: 'https://api.groq.com/openai/v1' })
  })
})