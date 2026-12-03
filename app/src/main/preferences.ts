import { BrowserWindow, ipcMain, nativeTheme } from 'electron'
import { BETA_FEATURES, betaOn, isBetaKey, type BetaKey } from '../shared/beta'
import { detectsMeetings, includesRecordingCredit, loadSettings, localeOf, recordingReminderOn, spokenSetting, stopsWhenCallEnds, updateSettings, visibilityOf, summaryLanguageSetting, transcriptionTimingSetting, summaryTimingSetting } from './settings'
import type { Settings } from './settings'
import { openSealed, sealKey } from './summaryProvider'
import { listRemoteModels } from './remoteModels'
import { systemLocale } from './locale'
import { PERMISSION_KINDS, type PermissionKind, type Permissions } from './permissions'
import { firstRunPlan, missing, nudge } from '../shared/onboarding'
import type { OnboardingPlan } from '../shared/types'
import { cleanJargon } from '../shared/jargon'
import { isLocale, setLanguage } from '../shared/i18n'
import { isSpoken, type Spoken } from '../shared/spoken'

const isKind = (k: unknown): k is PermissionKind => PERMISSION_KINDS.includes(k as PermissionKind)

/**
 * Settings, the first run (intro and permissions) and home's Finish setup: permissions (read, asked, or their System Settings pane), open at login, theme.
 * ask: whether this run may show the first run at all (fake mode only when a test sets the permissions).
 */
/** the first-run screens are on screen now (intro or permission steps, not yet finished): no call is offered meanwhile */
let firstRunShowing = false
export const onboardingShowing = (): boolean => firstRunShowing

export function hookPreferences(d: { file: string; permissions: Permissions; ask: boolean; setLogin(on: boolean): void; setTrayVisible(on: boolean): void; setShowNextMeeting(on: boolean): void; setDockVisible(on: boolean): void; loginOn(saved: boolean | undefined): boolean; /** the Mac's full name */ macName(): string
  /** quit and open again, for a permission the Mac applies only then; false when it can't now (recording) */
  relaunch(): boolean
  /** fake mode: a slow start, so tests see the launch screen */
  slowStartMs?: number
  detectionChanged?(on: boolean): void
  usedGranola?: boolean
  recordingPillChanged?(on: boolean): void
  /** a beta feature was turned on or off (shared/beta.ts) */
  betaChanged?(key: BetaKey, on: boolean): void
  /** the spoken language changed: the meeting being recorded follows it where it can */
  onSpoken?: (v: Spoken) => void
  /** the permissions this computer has (supportedKinds in platform.ts); a Mac has them all */
  kinds?: readonly PermissionKind[]; os?: string
  /** Windows and Linux: whether a calendar link is connected (the first run asks for one while none is) */
  calendarLinked?: () => boolean }) {
  const kinds = d.kinds ?? PERMISSION_KINDS
  const os = d.os ?? process.platform
  let plan: Promise<OnboardingPlan> | undefined
  // asked once per launch, so the list doesn't shrink under the person as they answer
  ipcMain.handle('onboarding:plan', () => (plan ??= (async () => {
    if (d.slowStartMs) await new Promise((r) => setTimeout(r, d.slowStartMs))
    const s = loadSettings(d.file)
    if (!d.ask || s.welcomed) return { intro: false, steps: [] }
    const p = await firstRunPlan({ granola: d.usedGranola && !s.granolaPromptHidden, ask: d.ask, welcomed: !!s.welcomed, introSeen: !!s.introSeen, status: await d.permissions.status(), kinds, ...(d.calendarLinked ? { calendarLink: { linked: d.calendarLinked() } } : {}) })
    firstRunShowing = p.intro || p.steps.length > 0 || !!p.granola
    return p
  })()))
  ipcMain.handle('onboarding:intro-seen', () => { updateSettings(d.file, { introSeen: true }) })
  ipcMain.handle('onboarding:done', () => { firstRunShowing = false; updateSettings(d.file, { welcomed: true }) })
  // home's Finish setup: what wasn't put away (fake mode, like the first run, only when a test sets the permissions)
  ipcMain.handle('onboarding:nudge', async () => (d.ask ? nudge(await d.permissions.status(), loadSettings(d.file).setupDismissed ?? [], kinds) : []))
  ipcMain.handle('onboarding:dismiss-nudge', async () => {
    updateSettings(d.file, { setupDismissed: missing(await d.permissions.status(), kinds).map((m) => m.kind) })
  })
  ipcMain.handle('onboarding:restore-nudge', () => { updateSettings(d.file, { setupDismissed: [] }) })
  ipcMain.handle('permissions:relaunch', () => d.relaunch())
  ipcMain.handle('permissions:status', () => d.permissions.status())
  ipcMain.handle('permissions:request', (_e, k: unknown) => (isKind(k) ? d.permissions.request(k) : 'unknown'))
  ipcMain.handle('permissions:open', (_e, k: unknown) => { if (isKind(k)) return d.permissions.openSettings(k) })
  const read = () => {
    const s = loadSettings(d.file)
    const visible = visibilityOf(s, os)
    // what the Mac says, so a change in System Settings shows here
    // locale: every window (main, card, widget) shows the interface language
    // language: the one picked ('' is the Mac's); locale: the one in use; systemLocale: the Mac's, for the picker
    return { detectMeetingsAutomatically: detectsMeetings(s), theme: s.theme ?? 'system', openAtLogin: d.loginOn(s.openAtLogin), showInMenuBar: visible.showInMenuBar, showNextMeeting: s.showNextMeeting !== false, showRecordingPill: visible.showRecordingPill, appVisibility: !visible.showInMenuBar ? 'dock' : visible.showInDock ? 'both' : 'menu-bar', language: isLocale(s.language) ? s.language : '', locale: localeOf(s, systemLocale()), systemLocale: systemLocale(), myName: s.myName?.trim() || d.macName(), macName: d.macName(), stopWhenCallEnds: stopsWhenCallEnds(s), recordingReminder: recordingReminderOn(s), liveTranscript: transcriptionTimingSetting(s) === 'live', transcriptionTiming: transcriptionTimingSetting(s), summaryTiming: summaryTimingSetting(s), includeRecordingCredit: includesRecordingCredit(s), beta: Object.fromEntries(BETA_FEATURES.map((f) => [f.key, betaOn(s, f.key)])) as Record<BetaKey, boolean>, keepRecordings: s.keepRecordings !== false, jargon: cleanJargon(s.jargon), spoken: spokenSetting(s), summaryLanguage: summaryLanguageSetting(s), summaryProvider: s.summaryProvider === 'remote' ? 'remote' : 'local', summaryBaseUrl: s.summaryBaseUrl ?? '', summaryModel: s.summaryModel ?? '', /** the API key itself never crosses to the renderer */ summaryKeySet: !!s.summaryKey , transcriptionProvider: s.transcriptionProvider ?? 'local', transcriptionBaseUrl: s.transcriptionBaseUrl ?? '', transcriptionModel: s.transcriptionModel ?? '', /** the STT API key itself never crosses to the renderer */ transcriptionKeySet: !!s.transcriptionKey }
  }
  ipcMain.handle('settings:get', read)
  ipcMain.handle('settings:detect-meetings', (_e, on: unknown) => {
    if (typeof on !== 'boolean' || on === detectsMeetings(loadSettings(d.file))) return
    updateSettings(d.file, { detectMeetingsAutomatically: on ? undefined : false })
    d.detectionChanged?.(on)
  })
  // what the person is called in meetings (who "You" is when naming voices); blank: the Mac's full name again
  ipcMain.handle('settings:name', (_e, v: unknown) => {
    if (typeof v !== 'string') return
    const name = v.replace(/\s+/g, ' ').trim().slice(0, 80)
    updateSettings(d.file, { myName: name && name !== d.macName() ? name : undefined })
  })
  // the interface language, applied at once: main's menus and notices, and every open window ('' is the Mac's)
  ipcMain.handle('settings:language', (_e, v: unknown) => {
    if (v !== '' && !isLocale(v)) return
    const locale = localeOf(updateSettings(d.file, { language: v || undefined }), systemLocale())
    setLanguage(locale)
    for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send('settings:language', locale)
    return locale
  })
  // '' is the meeting's own language; true: saved
  const setSummaryLanguage = (v: unknown): boolean => {
    if (v !== '' && !isLocale(v)) return false
    updateSettings(d.file, { summaryLanguage: v || undefined })
    return true
  }
  ipcMain.handle('settings:summary-language', (_e, v: unknown) => { setSummaryLanguage(v) })
  ipcMain.handle('settings:theme', (_e, v: unknown) => {
    if (v !== 'light' && v !== 'dark' && v !== 'system') return
    updateSettings(d.file, { theme: v === 'system' ? undefined : v })
    nativeTheme.themeSource = v
  })
  // on is the default, so only off is written down
  ipcMain.handle('settings:auto-stop', (_e, on: unknown) => {
    if (typeof on !== 'boolean') return
    updateSettings(d.file, { stopWhenCallEnds: on ? undefined : false })
  })
  const setTranscriptionTiming = (value: unknown) => {
    if (value !== 'live' && value !== 'after-call' && value !== 'manual') return false
    updateSettings(d.file, { transcriptionTiming: value, liveTranscript: value === 'live' ? undefined : false })
    return true
  }
  const setSummaryTiming = (value: unknown) => {
    if (value !== 'after-call' && value !== 'manual') return false
    updateSettings(d.file, { summaryTiming: value })
    return true
  }
  ipcMain.handle('settings:transcription-timing', (_e, value: unknown) => { setTranscriptionTiming(value) })
  // Settings → Transcription: the provider (local whisper, Deepgram, or an OpenAI-compatible STT service), its
  // address and model, and its API key — sealed like the summary service's (summaryProvider.ts)
  ipcMain.handle('settings:transcription-provider', (_e, v: unknown) => {
    if (!v || typeof v !== 'object') return
    const { provider, baseUrl, model, apiKey } = v as Record<string, unknown>
    const patch: Partial<Settings> = {}
    if (provider === 'local' || provider === 'deepgram' || provider === 'openai') patch.transcriptionProvider = provider
    if (typeof baseUrl === 'string') patch.transcriptionBaseUrl = baseUrl.trim().slice(0, 500) || undefined
    if (typeof model === 'string') patch.transcriptionModel = model.trim().slice(0, 200) || undefined
    if (typeof apiKey === 'string') patch.transcriptionKey = apiKey ? sealKey(apiKey) : undefined
    if (!Object.keys(patch).length) return
    updateSettings(d.file, patch)
  })
  ipcMain.handle('settings:transcription-provider-test', async (_e, v: unknown): Promise<{ ok: boolean; error?: string }> => {
    const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
    const s = loadSettings(d.file)
    const apiKey = typeof o.apiKey === 'string' && o.apiKey ? o.apiKey : s.transcriptionKey ? openSealed(s.transcriptionKey) : ''
    const provider = (typeof o.provider === 'string' ? o.provider : s.transcriptionProvider) as 'deepgram' | 'openai'
    if (provider !== 'deepgram' && provider !== 'openai') return { ok: true }
    if (!apiKey) return { ok: false, error: 'The API key is needed.' }
    const baseUrl = typeof o.baseUrl === 'string' && o.baseUrl.trim() ? o.baseUrl.trim() : s.transcriptionBaseUrl ?? ''
    try {
      if (provider === 'openai') {
        if (!baseUrl) return { ok: false, error: 'The service address is needed.' }
        const answer = await listRemoteModels({ baseUrl, apiKey })
        return answer.ok ? { ok: true } : { ok: false, error: answer.error }
      }
      const res = await fetch('https://api.deepgram.com/v1/projects', { headers: { authorization: `Token ${apiKey}` }, signal: AbortSignal.timeout(15_000) })
      // 403: the key authenticated but may only transcribe (no project scope) — still a working key for listening
      if (res.ok || res.status === 403) return { ok: true }
      return { ok: false, error: res.status === 401 ? 'Deepgram did not accept this key (401). Check it was copied whole.' : `api.deepgram.com answered ${res.status}` }
    } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) } }
  })
  // Settings → AI provider / Transcription: the models an OpenAI-compatible service offers (GET /v1/models)
  ipcMain.handle('settings:models-list', async (_e, v: unknown): Promise<{ ok: boolean; models?: string[]; error?: string }> => {
    const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
    const s = loadSettings(d.file)
    const apiKey = typeof o.apiKey === 'string' && o.apiKey ? o.apiKey : s.transcriptionKey ? openSealed(s.transcriptionKey) : s.summaryKey ? openSealed(s.summaryKey) : ''
    const baseUrl = typeof o.baseUrl === 'string' && o.baseUrl.trim() ? o.baseUrl.trim() : s.transcriptionBaseUrl ?? s.summaryBaseUrl ?? ''
    if (!baseUrl) return { ok: false, error: 'The service address is needed.' }
    if (!apiKey) return { ok: false, error: 'The API key is needed.' }
    return listRemoteModels({ baseUrl, apiKey })
  })
  ipcMain.handle('settings:summary-timing', (_e, value: unknown) => { setSummaryTiming(value) })
  ipcMain.handle('settings:live-transcript', (_e, on: unknown) => {
    if (typeof on === 'boolean') setTranscriptionTiming(on ? 'live' : 'after-call')
  })
  ipcMain.handle('settings:recording-reminder', (_e, on: unknown) => {
    if (typeof on !== 'boolean') return
    updateSettings(d.file, { recordingReminder: on ? undefined : false })
  })
  ipcMain.handle('settings:recording-credit', (_e, on: unknown) => {
    if (typeof on === 'boolean') updateSettings(d.file, { includeRecordingCredit: on ? undefined : false })
  })
  // Settings → Beta: only the features there are, each off unless turned on (nothing is stored for off)
  ipcMain.handle('settings:beta', (_e, key: unknown, on: unknown) => {
    if (!isBetaKey(key) || typeof on !== 'boolean') return
    updateSettings(d.file, { [key]: on ? true : undefined })
    d.betaChanged?.(key, on)
  })
  ipcMain.handle('settings:keep-recordings', (_e, on: unknown) => {
    if (typeof on !== 'boolean') return
    const s = loadSettings(d.file)
    updateSettings(d.file, { keepRecordings: on ? undefined : false,
      recordingsOffAt: on ? undefined : s.keepRecordings === false && s.recordingsOffAt != null ? s.recordingsOffAt : Date.now() })
  })
  // the whole list each time, cleaned the same way the page cleans it; what was kept comes back
  const setJargon = (v: unknown): string[] => {
    const jargon = cleanJargon(v)
    updateSettings(d.file, { jargon: jargon.length ? jargon : undefined })
    return jargon
  }
  ipcMain.handle('settings:jargon', (_e, v: unknown) => setJargon(v))
  // English only is the default, so only Multi-language or another language is written down; true: saved
  const setSpoken = (v: unknown): boolean => {
    if (!isSpoken(v)) return false
    updateSettings(d.file, { spoken: v === 'en' ? undefined : v })
    d.onSpoken?.(v)
    return true
  }
  ipcMain.handle('settings:spoken', (_e, v: unknown) => { setSpoken(v) })
  ipcMain.handle('settings:menu-bar', (_e, on: unknown) => {
    if (os === 'darwin' || typeof on !== 'boolean') return
    updateSettings(d.file, { showInMenuBar: on ? undefined : false })
    d.setTrayVisible(on)
  })
  ipcMain.handle('settings:next-meeting', (_e, on: unknown) => {
    if (typeof on !== 'boolean') return
    updateSettings(d.file, { showNextMeeting: on ? undefined : false })
    d.setShowNextMeeting(on)
  })
  const setRecordingPill = (on: boolean) => {
    const settings = loadSettings(d.file)
    const visible = visibilityOf({ ...settings, showRecordingPill: on }, os).showRecordingPill
    if ((settings.showRecordingPill !== false) === visible) return
    updateSettings(d.file, { showRecordingPill: visible ? undefined : false })
    d.recordingPillChanged?.(visible)
  }
  ipcMain.handle('settings:recording-pill', (_e, on: unknown) => {
    if (os === 'darwin' && typeof on === 'boolean') setRecordingPill(on)
  })
  ipcMain.handle('settings:visibility', (_e, choice: unknown) => {
    if (os !== 'darwin' || (choice !== 'both' && choice !== 'menu-bar' && choice !== 'dock')) return
    const menuBar = choice !== 'dock', dock = choice !== 'menu-bar'
    // Show the kept entry points before saving or hiding either one.
    if (menuBar) d.setTrayVisible(true)
    if (dock) d.setDockVisible(true)
    updateSettings(d.file, {
      showInMenuBar: menuBar ? undefined : false, showInDock: dock ? undefined : false,
      ...(!menuBar && { showRecordingPill: undefined }),
    })
    if (!menuBar) {
      d.recordingPillChanged?.(true)
      d.setTrayVisible(false)
    }
    if (!dock) d.setDockVisible(false)
  })
  ipcMain.handle('settings:login', (_e, on: unknown) => {
    const yes = on === true
    updateSettings(d.file, { openAtLogin: yes })
    d.setLogin(yes)
  })
  // AI apps (MCP) read and change these the same way Settings does
  return { setRecordingPill, read, setJargon, setSpoken, setSummaryLanguage, setTranscriptionTiming, setSummaryTiming }
}

