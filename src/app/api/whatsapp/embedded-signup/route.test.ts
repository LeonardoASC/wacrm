import { beforeEach, describe, expect, it, vi } from 'vitest'

let callerRole = 'admin'
let signedIn = true

const configInserts: Record<string, unknown>[] = []
const configUpdates: Record<string, unknown>[] = []


let storedConfig: Record<string, unknown> | null = null

function makeSupabaseMock() {
  function builder(table: string) {
    const result = () => {
      switch (table) {
        case 'profiles':
          return {
            data: { account_id: 'acct-1', account_role: callerRole },
            error: null,
          }
        case 'accounts':
          return { data: { id: 'acct-1', name: 'Acme' }, error: null }
        case 'whatsapp_config':
          return { data: storedConfig, error: null }
        default:
          return { data: null, error: null }
      }
    }

    const b: Record<string, unknown> = {}
    const chain = () => b
    for (const m of ['select', 'eq', 'neq']) b[m] = vi.fn(chain)
    b.insert = vi.fn((row: Record<string, unknown>) => {
      if (table === 'whatsapp_config') configInserts.push(row)
      return b
    })
    b.update = vi.fn((patch: Record<string, unknown>) => {
      if (table === 'whatsapp_config') configUpdates.push(patch)
      return b
    })
    b.single = vi.fn(async () => result())
    b.maybeSingle = vi.fn(async () => result())
    b.then = (resolve: (v: unknown) => unknown) => resolve({ data: null, error: null })
    return b
  }

  return {
    auth: {
      getUser: vi.fn(async () =>
        signedIn
          ? { data: { user: { id: 'user-1' } }, error: null }
          : { data: { user: null }, error: { message: 'no session' } },
      ),
    },
    from: vi.fn((table: string) => builder(table)),
  }
}

let supabaseMock = makeSupabaseMock()

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => supabaseMock),
}))

const serviceRole = vi.hoisted(() => ({ lookups: 0 }))

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({
    from: vi.fn(() => {
      serviceRole.lookups += 1
      const b: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'neq']) b[m] = vi.fn(() => b)
      b.maybeSingle = vi.fn(async () => ({ data: null, error: null }))
      return b
    }),
  })),
}))

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: vi.fn(() => 'plaintext-token'),
  encrypt: vi.fn(() => 'enc-token'),
}))

const meta = vi.hoisted(() => ({
  verifyPhoneNumber: vi.fn(async () => ({ id: '111222333', display_phone_number: '+1 555 0100' })),
  listWabaPhoneNumbers: vi.fn(async () => [{ id: '111222333' }]),
  registerPhoneNumber: vi.fn(async () => ({ success: true })),
  subscribeWabaToApp: vi.fn(async () => ({ success: true })),
  getSubscribedApps: vi.fn(async () => []),
  exchangeEmbeddedSignupCode: vi.fn(async () => 'business-token'),
}))
vi.mock('@/lib/whatsapp/meta-api', () => meta)

import { POST } from './route'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

function connect(overrides: Record<string, unknown> = {}) {
  return POST(
    new Request('http://localhost/api/whatsapp/embedded-signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'meta-code',
        waba_id: '444555666',
        event: 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING',
        ...overrides,
      }),
    }),
  )
}

beforeEach(() => {
  __resetRateLimitForTests()
  callerRole = 'admin'
  signedIn = true
  storedConfig = null
  configInserts.length = 0
  configUpdates.length = 0
  serviceRole.lookups = 0
  supabaseMock = makeSupabaseMock()
  for (const fn of Object.values(meta)) fn.mockClear()
  process.env.META_APP_ID = '1661500801542129'
  process.env.META_APP_SECRET = 'app-secret,other-secret'
  delete process.env.META_EMBEDDED_SIGNUP_APP_SECRET
})

describe('POST /api/whatsapp/embedded-signup', () => {
  it('refuses non-admins before exchanging the code', async () => {
    callerRole = 'agent'
    const res = await connect()
    expect(res.status).toBe(403)
    expect(meta.exchangeEmbeddedSignupCode).not.toHaveBeenCalled()
  })

  it('connects a coexistence number without calling /register', async () => {
    const res = await connect()
    const body = await res.json()

    expect(res.status).toBe(200)
    expect(body).toMatchObject({ success: true, coexistence: true, phone_number_id: '111222333' })
    expect(meta.exchangeEmbeddedSignupCode).toHaveBeenCalledWith({
      code: 'meta-code',
      appId: '1661500801542129',
      appSecret: 'app-secret',
    })
    expect(meta.registerPhoneNumber).not.toHaveBeenCalled()
    expect(meta.subscribeWabaToApp).toHaveBeenCalledWith({
      wabaId: '444555666',
      accessToken: 'business-token',
    })
    expect(configInserts).toHaveLength(1)
    expect(configInserts[0]).toMatchObject({
      account_id: 'acct-1',
      phone_number_id: '111222333',
      waba_id: '444555666',
      access_token: 'enc-token',
      status: 'connected',
    })
    expect(configInserts[0].registered_at).toEqual(expect.any(String))
  })

  it('leaves a Cloud-API-only number unregistered', async () => {
    const res = await connect({ event: 'FINISH', phone_number_id: '111222333' })
    const body = await res.json()
    expect(body).toMatchObject({ success: true, coexistence: false, registered: false })
    expect(configInserts[0].registered_at).toBeNull()
    expect(meta.registerPhoneNumber).not.toHaveBeenCalled()
  })

  it('rejects a phone number that is not under the WABA', async () => {
    const res = await connect({ phone_number_id: '999' })
    expect(res.status).toBe(400)
    expect(meta.subscribeWabaToApp).not.toHaveBeenCalled()
    expect(configInserts).toHaveLength(0)
  })

  it('asks for the manual form when the WABA has several numbers', async () => {
    meta.listWabaPhoneNumbers.mockResolvedValueOnce([{ id: '1' }, { id: '2' }])
    const res = await connect()
    expect(res.status).toBe(400)
    expect(configInserts).toHaveLength(0)
  })

  it('prefers META_EMBEDDED_SIGNUP_APP_SECRET when set', async () => {
    process.env.META_EMBEDDED_SIGNUP_APP_SECRET = 'dedicated'
    await connect()
    expect(meta.exchangeEmbeddedSignupCode).toHaveBeenCalledWith(
      expect.objectContaining({ appSecret: 'dedicated' }),
    )
  })
})
