'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Loader2, Smartphone } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

/**
 * "Connect with Meta" button for Settings → WhatsApp.
 *
 * Launches Meta's Embedded Signup with WhatsApp Business app onboarding
 * ("coexistence") enabled, so a number that is already in use in the
 * WhatsApp Business app on a phone keeps working there while the CRM
 * gets Cloud API access to the same number.
 *
 * Needs, at build time:
 *   NEXT_PUBLIC_META_APP_ID          — the Meta app (Tech Provider)
 *   NEXT_PUBLIC_META_ES_CONFIG_ID    — Facebook Login for Business config id
 *   NEXT_PUBLIC_META_SDK_VERSION     — optional, Graph version for FB.init
 * The card renders nothing when the first two are missing.
 */

const APP_ID = process.env.NEXT_PUBLIC_META_APP_ID ?? '';
const CONFIG_ID = process.env.NEXT_PUBLIC_META_ES_CONFIG_ID ?? '';
const SDK_VERSION = process.env.NEXT_PUBLIC_META_SDK_VERSION || 'v25.0';

type SessionInfo = {
  event: string;
  wabaId: string | null;
  phoneNumberId: string | null;
};

type FbLoginResponse = { authResponse?: { code?: string } | null };
type FbSdk = {
  init: (opts: Record<string, unknown>) => void;
  login: (cb: (res: FbLoginResponse) => void, opts: Record<string, unknown>) => void;
};

declare global {
  interface Window {
    FB?: FbSdk;
    fbAsyncInit?: () => void;
  }
}

let sdkPromise: Promise<FbSdk> | null = null;

function loadFacebookSdk(): Promise<FbSdk> {
  if (sdkPromise) return sdkPromise;
  sdkPromise = new Promise<FbSdk>((resolve, reject) => {
    if (window.FB) {
      resolve(window.FB);
      return;
    }
    window.fbAsyncInit = () => {
      window.FB!.init({
        appId: APP_ID,
        autoLogAppEvents: true,
        xfbml: false,
        version: SDK_VERSION,
      });
      resolve(window.FB!);
    };
    const script = document.createElement('script');
    script.src = 'https://connect.facebook.net/en_US/sdk.js';
    script.async = true;
    script.defer = true;
    script.crossOrigin = 'anonymous';
    script.onerror = () => {
      sdkPromise = null;
      reject(new Error('Failed to load the Facebook SDK'));
    };
    document.body.appendChild(script);
  });
  return sdkPromise;
}

export function WhatsAppEmbeddedSignup({
  canEdit,
  onConnected,
}: {
  canEdit: boolean;
  onConnected: () => void;
}) {
  const t = useTranslations('Settings.whatsapp.embeddedSignup');
  const [busy, setBusy] = useState(false);
  const sessionRef = useRef<SessionInfo | null>(null);
  const sessionWaiters = useRef<Array<() => void>>([]);

  const enabled = Boolean(APP_ID && CONFIG_ID);

  // Embedded Signup reports the selected WABA / phone number through a
  // postMessage from facebook.com, separately from the FB.login callback.
  useEffect(() => {
    if (!enabled) return;
    function onMessage(event: MessageEvent) {
      let host = '';
      try {
        host = new URL(event.origin).hostname;
      } catch {
        return;
      }
      if (host !== 'facebook.com' && !host.endsWith('.facebook.com')) return;
      let data: unknown = event.data;
      if (typeof data === 'string') {
        try {
          data = JSON.parse(data);
        } catch {
          return;
        }
      }
      const msg = data as {
        type?: string;
        event?: string;
        data?: { waba_id?: string; phone_number_id?: string; error_message?: string };
      };
      if (msg?.type !== 'WA_EMBEDDED_SIGNUP') return;
      if (msg.event === 'CANCEL' || msg.event === 'ERROR') {
        sessionRef.current = { event: msg.event, wabaId: null, phoneNumberId: null };
        if (msg.event === 'ERROR' && msg.data?.error_message) {
          toast.error(msg.data.error_message, { duration: 10000 });
        }
      } else if (msg.event?.startsWith('FINISH')) {
        sessionRef.current = {
          event: msg.event,
          wabaId: msg.data?.waba_id ?? null,
          phoneNumberId: msg.data?.phone_number_id ?? null,
        };
      } else {
        return;
      }
      const waiters = sessionWaiters.current;
      sessionWaiters.current = [];
      waiters.forEach((w) => w());
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [enabled]);

  // The session-info message and the login callback can land in either
  // order; give the message a few seconds after the code arrives.
  const waitForSession = useCallback((ms: number) => {
    if (sessionRef.current) return Promise.resolve(sessionRef.current);
    return new Promise<SessionInfo | null>((resolve) => {
      const timer = setTimeout(() => resolve(sessionRef.current), ms);
      sessionWaiters.current.push(() => {
        clearTimeout(timer);
        resolve(sessionRef.current);
      });
    });
  }, []);

  const finish = useCallback(
    async (code: string) => {
      const session = await waitForSession(4000);
      if (!session?.wabaId) {
        toast.error(t('missingSession'), { duration: 10000 });
        setBusy(false);
        return;
      }
      try {
        const res = await fetch('/api/whatsapp/embedded-signup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            code,
            waba_id: session.wabaId,
            phone_number_id: session.phoneNumberId,
            event: session.event,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
          toast.error(data.error || t('failed'), { duration: 12000 });
          return;
        }
        const name = data.phone_info?.verified_name || data.phone_info?.display_phone_number || '';
        toast.success(
          data.coexistence ? t('connectedCoexistence', { name }) : t('connectedCloudOnly', { name }),
          { duration: 10000 }
        );
        onConnected();
      } catch {
        toast.error(t('failed'));
      } finally {
        setBusy(false);
      }
    },
    [onConnected, t, waitForSession]
  );

  async function launch() {
    setBusy(true);
    sessionRef.current = null;
    let FB: FbSdk;
    try {
      FB = await loadFacebookSdk();
    } catch {
      toast.error(t('sdkFailed'));
      setBusy(false);
      return;
    }
    FB.login(
      (response) => {
        const code = response?.authResponse?.code;
        if (!code) {
          // Closed the window or declined — not an error worth shouting about.
          setBusy(false);
          if (sessionRef.current?.event !== 'ERROR') toast.message(t('cancelled'));
          return;
        }
        void finish(code);
      },
      {
        config_id: CONFIG_ID,
        response_type: 'code',
        override_default_response_type: true,
        extras: {
          setup: {},
          featureType: 'whatsapp_business_app_onboarding',
          sessionInfoVersion: '3',
        },
      }
    );
  }

  if (!enabled) return null;

  return (
    <Card className="bg-card border-border">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-foreground">
          <Smartphone className="size-4 text-primary" />
          {t('title')}
        </CardTitle>
        <CardDescription>{t('description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <ul className="list-disc space-y-1 pl-5 text-sm text-muted-foreground">
          <li>{t('requirementApp')}</li>
          <li>{t('requirementPhone')}</li>
          <li>{t('requirementSync')}</li>
        </ul>
        <Button onClick={launch} disabled={!canEdit || busy}>
          {busy ? (
            <>
              <Loader2 className="size-4 animate-spin" />
              {t('connecting')}
            </>
          ) : (
            t('button')
          )}
        </Button>
        {!canEdit && <p className="text-xs text-muted-foreground">{t('adminOnly')}</p>}
      </CardContent>
    </Card>
  );
}
