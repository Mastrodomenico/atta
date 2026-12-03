import { describe, expect, it, vi } from 'vitest'
import { listRemoteModels } from '../src/main/remoteModels'

/** the models GET /v1/models answers with, as a plain Response */
const answer = (data: unknown, ok = true, status = 200) =>
  ({ ok, status, json: async () => ({ data }), text: async () => '' }) as unknown as Response

describe('the model list (Settings → AI provider / Transcription)', () => {
  it("lists the service's own models, sorted, from {base}/v1/models", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe('https://api.openai.com/v1/models')
      expect((init?.headers as Record<string, string>).authorization).toContain(String.fromCharCode(66, 101, 97, 114, 101, 114))
      return answer([{ id: 'gpt-4o-mini' }, { id: 'gpt-4o' }, { not: 'a model' }, 'nope'])
    })
    const r = await listRemoteModels({ baseUrl: 'https://api.openai.com/v1', apiKey: 'the key' }, fetchMock as unknown as typeof fetch)
    expect(r).toEqual({ ok: true, models: ['gpt-4o', 'gpt-4o-mini'] })
  })
  it('adds /v1/models to a base without a version, and drops a stray trailing slash', async () => {
    const urls: string[] = []
    const fetchMock = vi.fn(async (url: string) => { urls.push(url); return answer([]) })
    await listRemoteModels({ baseUrl: 'https://api.groq.com/openai/v1/', apiKey: 'the key' }, fetchMock as unknown as typeof fetch)
    expect(urls).toEqual(['https://api.groq.com/openai/v1/models'])
  })
  it('stays a free-text field when the service has no list (an error answers)', async () => {
    const fetchMock = vi.fn(async () => answer([], false, 404))
    const r = await listRemoteModels({ baseUrl: 'https://example.test/v1', apiKey: 'the key' }, fetchMock as unknown as typeof fetch)
    expect(r.ok).toBe(false)
    expect(r.error).toContain('404')
  })
  it('says what went wrong when the service cannot be reached', async () => {
    const fetchMock = vi.fn(async () => { throw new Error('offline') })
    const r = await listRemoteModels({ baseUrl: 'https://example.test/v1', apiKey: 'the key' }, fetchMock as unknown as typeof fetch)
    expect(r).toMatchObject({ ok: false, error: 'offline' })
  })
})