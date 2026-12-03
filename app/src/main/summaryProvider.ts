import { ipcMain, safeStorage } from 'electron'
import { createRemoteLlm, type RemoteConfig } from '../engine/remote'
import type { ChatRequest, Engine } from './engine'
import { loadSettings, updateSettings, type Settings } from './settings'

// sealed like the calendar links (index.ts): the system keychain (safeStorage) where there is one, scrambled without
// (shared with the transcription key, asr/remote.ts, which never sees the plain key either)
export const sealKey = (plain: string) => (safeStorage.isEncryptionAvailable() ? `k:${safeStorage.encryptString(plain).toString('base64')}` : `b:${Buffer.from(plain).toString('base64')}`)
export const openSealed = (sealed: string) => (sealed.startsWith('k:') ? safeStorage.decryptString(Buffer.from(sealed.slice(2), 'base64'))
  : sealed.startsWith('b:') ? Buffer.from(sealed.slice(2), 'base64').toString() : '')

/** Settings → Summary → AI provider was switched to the remote service (a mode, not a working setup) */
export const summaryRemoteChosen = (s: Settings): boolean => s.summaryProvider === 'remote'

/** the remote provider as a working setup, or undefined: the local model (a half-configured service falls back to it) */
export function summaryRemoteConfig(s: Settings): RemoteConfig | undefined {
  if (!summaryRemoteChosen(s)) return undefined
  const baseUrl = s.summaryBaseUrl?.trim(), model = s.summaryModel?.trim()
  const apiKey = s.summaryKey ? openSealed(s.summaryKey) : ''
  return baseUrl && model && apiKey ? { baseUrl, model, apiKey } : undefined
}

/**
 * The local engine, with summaries routed to a remote service when Settings asked for it. The remote path never
 * touches the worker: no model loads (the card is free), tokens stream straight from the service, and the local
 * control cleaners are not in the way. The local embedder (meaning search) keeps its own path either way.
 * A provider change between calls says the engine went away (onExit), so the notes model forgets what it had loaded.
 */
export function createRoutingEngine(local: Engine, o: { config: () => RemoteConfig | undefined; /** the mode was picked while the setup is incomplete (for the log) */ chosen?: () => boolean }): Engine {
  const exits: (() => void)[] = []
  local.onExit(() => { for (const cb of [...exits]) cb() })
  /** the last mode an engine call saw: a change means what the notes model thinks is loaded is not */
  let was: 'local' | 'remote' | undefined
  let saidIncomplete = false
  const now = (): RemoteConfig | undefined => {
    const c = o.config()
    const mode = c ? ('remote' as const) : ('local' as const)
    if (was !== undefined && mode !== was) {
      console.info('NOTES', mode === 'remote' ? 'summaries come from the remote provider; the local model is let go' : 'summaries come from the local model again')
      for (const cb of [...exits]) cb()
    }
    was = mode
    if (mode === 'local' && !saidIncomplete && o.chosen?.()) {
      saidIncomplete = true
      console.warn('NOTES', 'the remote provider is missing its address, model or key; summaries fall back to the local model')
    }
    return c
  }
  let cache: { key: string; llm: ReturnType<typeof createRemoteLlm> } | undefined
  const forRemote = (c: RemoteConfig) => {
    const key = `${c.baseUrl}\n${c.model}\n${c.apiKey}`
    if (cache?.key !== key) cache = { key, llm: createRemoteLlm(c) }
    return cache.llm
  }
  return {
    load(modelPath: string, contextSize: number, minContext: number, signal?: AbortSignal) {
      const c = now()
      return c ? Promise.resolve({ contextSize }) : local.load(modelPath, contextSize, minContext, signal)
    },
    async unload() {
      was = undefined
      await local.unload()
    },
    count(texts: string[], signal?: AbortSignal) {
      const c = now()
      return c ? Promise.resolve(forRemote(c).count(texts)) : local.count(texts, signal)
    },
    chat(req: ChatRequest, onToken: (text: string) => void, signal?: AbortSignal) {
      const c = now()
      if (c) return forRemote(c).chat({ messages: req.messages, maxTokens: req.maxTokens, thoughtBudget: req.thoughtBudget ?? 0, ...(req.temperature !== undefined ? { temperature: req.temperature } : {}) }, onToken, signal)
      return local.chat(req, onToken, signal)
    },
    /** the Ask agent needs the local model's tools; remote summaries don't give it */
    get agent() {
      const c = now()
      return c ? undefined : local.agent
    },
    preload(messages: Parameters<Engine['preload']>[0], signal?: AbortSignal) {
      const c = now()
      return c ? Promise.resolve(0) : local.preload(messages, signal)
    },
    embed: (modelPath: string, texts: string[]) => local.embed(modelPath, texts),
    unloadEmbed: () => local.unloadEmbed(),
    onExit(cb: () => void) { exits.push(cb) },
    dispose() { local.dispose() },
  }
}

/** Settings → Summary → AI provider: what is saved, and a test of the service as it is (saved or just typed) */
export function hookSummaryProvider(d: { file: string }) {
  ipcMain.handle('settings:summary-provider', (_e, v: unknown) => {
    if (!v || typeof v !== 'object') return
    const { provider, baseUrl, model, apiKey } = v as Record<string, unknown>
    const patch: Partial<Settings> = {}
    if (provider === 'local' || provider === 'remote') patch.summaryProvider = provider
    if (typeof baseUrl === 'string') patch.summaryBaseUrl = baseUrl.trim().slice(0, 500) || undefined
    if (typeof model === 'string') patch.summaryModel = model.trim().slice(0, 200) || undefined
    if (typeof apiKey === 'string') patch.summaryKey = apiKey ? sealKey(apiKey) : undefined
    if (!Object.keys(patch).length) return
    updateSettings(d.file, patch)
  })
  ipcMain.handle('settings:summary-provider-test', async (_e, v: unknown) => {
    const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
    const s = loadSettings(d.file)
    const baseUrl = typeof o.baseUrl === 'string' && o.baseUrl.trim() ? o.baseUrl.trim() : s.summaryBaseUrl ?? ''
    const model = typeof o.model === 'string' && o.model.trim() ? o.model.trim() : s.summaryModel ?? ''
    const apiKey = typeof o.apiKey === 'string' && o.apiKey ? o.apiKey : s.summaryKey ? openSealed(s.summaryKey) : ''
    if (!baseUrl || !model || !apiKey) return { ok: false, error: 'The address, model and API key are all needed.' }
    try {
      const answer = await createRemoteLlm({ baseUrl, model, apiKey }).chat(
        { messages: [{ role: 'user', content: 'Reply with the single word: hello' }], maxTokens: 16, thoughtBudget: 0, temperature: 0 },
        () => {},
        AbortSignal.timeout(20_000),
      )
      return answer ? { ok: true } : { ok: false, error: 'The service replied with no text.' }
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  })
}
