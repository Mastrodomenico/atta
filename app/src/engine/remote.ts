/** An OpenAI-compatible chat service instead of the local model (Settings → Summary → AI provider). */
import type { EngineMessage } from '../shared/engine-protocol'
import type { EngineLog } from './llm'

/** what Settings saved: a service speaking OpenAI's /chat/completions */
export type RemoteConfig = { baseUrl: string; model: string; apiKey: string }

/** the /chat/completions address of a base URL (a base that already ends in one is taken as it is) */
const endpoint = (base: string): string => {
  const b = base.replace(/\/+$/, '')
  return /\/chat\/completions$/.test(b) ? b : b + '/chat/completions'
}

/**
 * The notes model as a remote service: the same load/count/preload/chat interface createLlm gives the worker, with
 * fetch and SSE only. What the service writes is passed on as it arrives — remote models don't emit the local control
 * syntax, so none of the local cleaners (control.ts) touch it. Search is unaffected: the local embedder has its own
 * path and keeps running beside this.
 */
export function createRemoteLlm(config: RemoteConfig, o: { log?: EngineLog } = {}) {
  const log = o.log ?? (() => {})
  /** a token count without a tokenizer on this side: the same guess long lines are cut by (readAhead) */
  const guess = (s: string) => Math.ceil(s.length / 3)

  return {
    /** nothing to load: says yes, so the notes model (notes/model.ts) goes straight to writing */
    async load(_modelPath: string, contextSize: number): Promise<{ contextSize: number; gpu: false; gpuLayers: 0 }> {
      return { contextSize, gpu: false, gpuLayers: 0 }
    },
    async unload(): Promise<void> {},
    count(texts: string[]): number[] {
      return texts.map(guess)
    },
    /** nothing to read ahead: the service reads the whole prompt with the answer (tokens read: none) */
    async preload(): Promise<number> {
      return 0
    },
    /**
     * The answer, streamed as it is written (onToken). thought: a reasoning field some services add, never shown.
     * A stop mid-stream keeps what was written, like the local model's stopOnAbortSignal.
     */
    async chat(req: { messages: EngineMessage[]; maxTokens?: number; thoughtBudget: number; temperature?: number }, onToken: (text: string, thought?: boolean) => void, signal?: AbortSignal, onTiming?: (text: string) => void): Promise<string> {
      signal?.throwIfAborted()
      const t0 = performance.now()
      let res: Response
      try {
        res = await fetch(endpoint(config.baseUrl), {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` },
          body: JSON.stringify({
            model: config.model, stream: true, messages: req.messages,
            ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
            ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
          }),
          signal,
        })
      } catch (e) {
        if (signal?.aborted) throw e
        throw new Error(`Could not reach ${config.baseUrl} (${e instanceof Error ? e.message : String(e)})`)
      }
      if (!res.ok) {
        const body = await res.text().catch(() => '')
        let said = body.slice(0, 300)
        try {
          const j = JSON.parse(body) as { error?: { message?: string } | string }
          said = (typeof j.error === 'string' ? j.error : j.error?.message) ?? said
        } catch { /* not JSON: the whole body is the message */ }
        throw new Error(`${config.baseUrl} answered ${res.status}${said ? `: ${said}` : ''}`)
      }
      if (!res.body) throw new Error(`${config.baseUrl} sent no reply`)
      const read = res.body.getReader(), decode = new TextDecoder()
      /** the SSE lines so far: an unfinished last line waits for the next packet */
      let buffer = '', text = ''
      try {
        for (;;) {
          const { done, value } = await read.read()
          if (value) buffer += decode.decode(value, { stream: true })
          const lines = buffer.split('\n')
          buffer = done ? '' : lines.pop() ?? ''
          for (const line of lines) {
            const d = line.trim()
            if (!d.startsWith('data:')) continue
            const data = d.slice(5).trim()
            if (!data || data === '[DONE]') continue
            let chunk: { choices?: Array<{ delta?: { content?: string; reasoning?: string; reasoning_content?: string } }> }
            try { chunk = JSON.parse(data) } catch { log('warn', `a line from ${config.baseUrl} was not understood`); continue }
            const delta = chunk.choices?.[0]?.delta
            const thought = delta?.reasoning ?? delta?.reasoning_content
            if (thought) onToken(thought, true)
            if (delta?.content) { text += delta.content; onToken(delta.content) }
          }
          if (done) break
        }
      } catch (e) {
        if (signal?.aborted) return text
        throw e
      } finally {
        await read.cancel().catch(() => {})
        const s = (ms: number) => `${(ms / 1000).toFixed(1)} s`
        onTiming?.(`remote ${config.model} wrote ${text.length.toLocaleString('en-US')} chars ${s(performance.now() - t0)}`)
      }
      return text
    },
  }
}
