/**
 * The models an OpenAI-compatible service offers (Settings → AI provider / Transcription): GET {base}/v1/models with
 * the saved key, the list endpoint every OpenAI-compatible service answers. A service that does not have it answers
 * an error, and the picker stays a free-text field.
 */
export async function listRemoteModels(o: { baseUrl: string; apiKey: string }, fetchImpl: typeof fetch = fetch): Promise<{ ok: boolean; models?: string[]; error?: string }> {
  const base = o.baseUrl.trim().replace(/\/+$/, '').replace(/\/models$/, '')
  const url = /\/v\d+$/.test(base) ? `${base}/models` : `${base}/v1/models`
  try {
    const res = await fetchImpl(url, { headers: { authorization: `Bearer ${o.apiKey}` }, signal: AbortSignal.timeout(15_000) })
    if (!res.ok) return { ok: false, error: `${new URL(url).host} answered ${res.status}` }
    const j = await res.json() as { data?: unknown }
    const models = Array.isArray(j.data)
      ? j.data.map((m) => (m && typeof m === 'object' ? (m as { id?: unknown }).id : undefined))
        .filter((id): id is string => typeof id === 'string' && !!id.trim()).sort()
      : undefined
    return models ? { ok: true, models } : { ok: false, error: `${new URL(url).host} sent no model list` }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}