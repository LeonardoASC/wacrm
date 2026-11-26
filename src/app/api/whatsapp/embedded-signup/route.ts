import { NextResponse } from 'next/server'
import { createClient as createAdminClient } from '@supabase/supabase-js'
import {
  ForbiddenError,
  UnauthorizedError,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import {
  exchangeEmbeddedSignupCode,
  listWabaPhoneNumbers,
  subscribeWabaToApp,
  verifyPhoneNumber,
} from '@/lib/whatsapp/meta-api'
import {
  explainMetaError,
  metaErrorPayload,
  type MetaConnectStep,
  type MetaErrorContext,
} from '@/lib/whatsapp/meta-error-explain'
import { isNumericMetaId, phoneNumberBelongsToWaba } from '@/lib/whatsapp/waba-pairing'
import { encrypt } from '@/lib/whatsapp/encryption'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'

/**
 * POST /api/whatsapp/embedded-signup
 *
 * Completes Meta's Embedded Signup flow launched from Settings → WhatsApp.
 *
 * Body: { code, waba_id, phone_number_id?, event? }
 *   - code:            the FB.login authResponse.code (expires ~30s after issue)
 *   - waba_id:         from the WA_EMBEDDED_SIGNUP session-info message
 *   - phone_number_id: from the same message. The coexistence completion
 *                      event (FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING) only
 *                      carries waba_id, so when it is missing we look the
 *                      number up under the WABA.
 *   - event:           the session-info event name, used to tell a
 *                      coexistence onboarding (number stays live in the
 *                      WhatsApp Business app) from a Cloud-API-only one.
 *
 * Coexistence numbers are already registered by Meta, so this route never
 * calls /register: doing so would take the number away from the phone app.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createAdminClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
  }
  return _adminClient
}

const COEXISTENCE_EVENT = 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING'

function embeddedSignupAppId(): string | null {
  return (
    process.env.META_APP_ID?.trim() ||
    process.env.NEXT_PUBLIC_META_APP_ID?.trim() ||
    null
  )
}

/**
 * Secret of the app that owns the Embedded Signup configuration.
 * META_APP_SECRET may hold a comma-separated list (one per app, for
 * webhook signature checks); a dedicated variable wins when set,
 * otherwise the first entry is used.
 */
function embeddedSignupAppSecret(): string | null {
  const dedicated = process.env.META_EMBEDDED_SIGNUP_APP_SECRET?.trim()
  if (dedicated) return dedicated
  const first = process.env.META_APP_SECRET?.split(',')[0]?.trim()
  return first || null
}

function metaFailure(err: unknown, step: MetaConnectStep, ctx: MetaErrorContext) {
  const explained = explainMetaError(err, step, ctx)
  console.error(`[whatsapp/embedded-signup] Meta ${step} failed:`, explained.metaMessage, {
    code: explained.code,
    subcode: explained.subcode,
    fbtrace_id: explained.fbtraceId,
  })
  return NextResponse.json(
    { error: explained.summary, meta: metaErrorPayload(explained) },
    { status: explained.httpStatus },
  )
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('admin')

    const limit = checkRateLimit(`whatsapp-admin:${userId}`, RATE_LIMITS.whatsappAdmin)
    if (!limit.success) return rateLimitResponse(limit)

    const appId = embeddedSignupAppId()
    const appSecret = embeddedSignupAppSecret()
    if (!appId || !appSecret) {
      return NextResponse.json(
        {
          error:
            'Embedded Signup is not configured on the server. Set META_APP_ID and META_APP_SECRET (or META_EMBEDDED_SIGNUP_APP_SECRET).',
        },
        { status: 500 }
      )
    }

    const body = (await request.json().catch(() => ({}))) as {
      code?: unknown
      waba_id?: unknown
      phone_number_id?: unknown
      event?: unknown
    }
    const code = typeof body.code === 'string' ? body.code.trim() : ''
    const wabaId = typeof body.waba_id === 'string' ? body.waba_id.trim() : ''
    let phoneNumberId =
      typeof body.phone_number_id === 'string' ? body.phone_number_id.trim() : ''
    const event = typeof body.event === 'string' ? body.event : null
    const coexistence = event === COEXISTENCE_EVENT

    if (!code) {
      return NextResponse.json(
        { error: 'Missing the authorization code returned by Meta. Run the connection again.' },
        { status: 400 }
      )
    }
    if (!isNumericMetaId(wabaId)) {
      return NextResponse.json(
        {
          error:
            'Meta did not return a WhatsApp Business Account ID. Finish every step of the Meta window and try again.',
        },
        { status: 400 }
      )
    }
    if (phoneNumberId && !isNumericMetaId(phoneNumberId)) {
      return NextResponse.json({ error: 'Invalid phone number ID from Meta.' }, { status: 400 })
    }

    // 1) Exchange the code right away — Meta expires it after ~30s.
    let accessToken: string
    try {
      accessToken = await exchangeEmbeddedSignupCode({ code, appId, appSecret })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      console.error('[whatsapp/embedded-signup] code exchange failed:', message)
      return NextResponse.json(
        {
          error: `Could not exchange the Meta authorization code for a token: ${message}. Run the connection again (the code expires after 30 seconds).`,
        },
        { status: 400 }
      )
    }

    const metaCtx: MetaErrorContext = { phoneNumberId: phoneNumberId || null, wabaId }

    // 2) Resolve / confirm the phone number under the WABA.
    let wabaNumbers
    try {
      wabaNumbers = await listWabaPhoneNumbers({ wabaId, accessToken })
    } catch (err) {
      return metaFailure(err, 'waba_phone_numbers', metaCtx)
    }
    if (!phoneNumberId) {
      if (wabaNumbers.length !== 1) {
        return NextResponse.json(
          {
            error:
              wabaNumbers.length === 0
                ? `The WhatsApp Business Account ${wabaId} has no phone number yet.`
                : `The WhatsApp Business Account ${wabaId} has ${wabaNumbers.length} phone numbers; connect the one you want with the manual form below.`,
          },
          { status: 400 }
        )
      }
      phoneNumberId = wabaNumbers[0].id
      metaCtx.phoneNumberId = phoneNumberId
    } else if (!phoneNumberBelongsToWaba(wabaNumbers, phoneNumberId)) {
      return NextResponse.json(
        { error: `Phone number ${phoneNumberId} is not listed under WhatsApp Business Account ${wabaId}.` },
        { status: 400 }
      )
    }

    // 3) Same one-number-per-account rule as the manual form (issue #136).
    const { data: claimed, error: claimedError } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('account_id')
      .eq('phone_number_id', phoneNumberId)
      .neq('account_id', accountId)
      .maybeSingle()
    if (claimedError) {
      console.error('[whatsapp/embedded-signup] ownership check failed:', claimedError)
      return NextResponse.json({ error: 'Could not validate the phone number.' }, { status: 500 })
    }
    if (claimed) {
      return NextResponse.json(
        { error: 'This WhatsApp number is already linked to another account in this CRM.' },
        { status: 409 }
      )
    }

    // 4) Read the number with the new token.
    let phoneInfo
    try {
      phoneInfo = await verifyPhoneNumber({ phoneNumberId, accessToken })
    } catch (err) {
      return metaFailure(err, 'verify_number', metaCtx)
    }

    // 5) Subscribe the WABA to this app so webhooks are delivered.
    //    No /register here — see the header comment.
    try {
      await subscribeWabaToApp({ wabaId, accessToken })
    } catch (err) {
      return metaFailure(err, 'subscribe_waba', metaCtx)
    }

    // 6) Persist, keeping the existing verify_token (the webhook callback
    //    is app-level and was already verified).
    let encryptedAccessToken: string
    try {
      encryptedAccessToken = encrypt(accessToken)
    } catch (err) {
      console.error('[whatsapp/embedded-signup] encryption failed:', err)
      return NextResponse.json(
        { error: 'Could not encrypt the access token. Check ENCRYPTION_KEY on the server.' },
        { status: 500 }
      )
    }

    const now = new Date().toISOString()
    const row = {
      phone_number_id: phoneNumberId,
      waba_id: wabaId,
      access_token: encryptedAccessToken,
      status: 'connected',
      connected_at: now,
      // A coexistence number is registered by Meta as part of onboarding.
      // A Cloud-API-only number still needs /register with a PIN, which
      // the manual form below handles.
      registered_at: coexistence ? now : null,
      subscribed_apps_at: now,
      last_registration_error: null,
      updated_at: now,
    }

    const { data: existing } = await supabase
      .from('whatsapp_config')
      .select('id')
      .eq('account_id', accountId)
      .maybeSingle()

    const { error: writeError } = existing
      ? await supabase.from('whatsapp_config').update(row).eq('account_id', accountId)
      : await supabase
          .from('whatsapp_config')
          .insert({ account_id: accountId, user_id: userId, verify_token: null, ...row })

    if (writeError) {
      console.error('[whatsapp/embedded-signup] save failed:', writeError)
      return NextResponse.json({ error: 'Could not save the WhatsApp connection.' }, { status: 500 })
    }

    return NextResponse.json({
      success: true,
      coexistence,
      registered: coexistence,
      phone_number_id: phoneNumberId,
      waba_id: wabaId,
      phone_info: phoneInfo,
    })
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
      return toErrorResponse(error)
    }
    console.error('[whatsapp/embedded-signup] unexpected error:', error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
