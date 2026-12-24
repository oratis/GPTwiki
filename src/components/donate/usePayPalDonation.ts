'use client';

import { useState, useEffect, useRef } from 'react';
import { useI18n } from '@/lib/i18n/context';
import { donationAmount } from '@/lib/paypal/amount';
import { loadPayPalSdk, paymentErrorKey } from '@/lib/paypal/browser';

const PENDING_PAYMENT_KEY = 'gptwiki:paypal-pending';

function rememberPayment(orderId: string | null) {
  try {
    if (orderId) sessionStorage.setItem(PENDING_PAYMENT_KEY, orderId);
    else sessionStorage.removeItem(PENDING_PAYMENT_KEY);
  } catch { /* Private browsing can disable storage; in-memory recovery still works. */ }
}

declare global {
  interface Window {
    paypal?: {
      createInstance: (config: {
        clientId: string;
        components: string[];
      }) => Promise<{
        findEligibleMethods: (opts?: { currencyCode: string }) => Promise<{
          isEligible: (method: string) => boolean;
        }>;
        createPayPalOneTimePaymentSession: (opts: {
          onApprove: (data: { orderId: string }) => void;
          onCancel: (data: unknown) => void;
          onError: (error: unknown) => void;
        }) => Promise<{
          start: (
            opts: { presentationMode: string },
            orderPromise: Promise<{ orderId: string }>
          ) => Promise<void>;
        }>;
      }>;
    };
  }
}

/**
 * PayPal checkout state. It lives in the page, not in the panel, so switching
 * payment method neither reloads the SDK nor forgets an unconfirmed payment.
 */
export function usePayPalDonation(amount: string, onPaid: () => void) {
  const { t } = useI18n();
  const [sdkReady, setSdkReady] = useState(false);
  const [sdkFailed, setSdkFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [pendingOrder, setPendingOrder] = useState<string | null>(null);
  const busyRef = useRef(false);
  const [processing, setProcessing] = useState(false);
  const [error, setError] = useState('');
  const sessionRef = useRef<{
    start: (
      opts: { presentationMode: string },
      orderPromise: Promise<{ orderId: string }>
    ) => Promise<void>;
  } | null>(null);

  /** Show why a payment failed, and stop offering PayPal if no payment can work. */
  function reportFailure(code: string) {
    const key = paymentErrorKey(code);
    // The SDK can follow a refused order with an error of its own, which must not
    // replace the reason already shown.
    setError((shown) => (key === 'donate.error' && shown) || t(key));
    if (key !== 'donate.unavailable') return;
    // PayPal loads normally for a restricted account and only refuses the order,
    // so this is the first moment the page can know.
    setSdkReady(false);
    setSdkFailed(true);
    busyRef.current = false;
    setProcessing(false);
  }

  async function captureOrder(orderId: string) {
    setPendingOrder(orderId);
    rememberPayment(orderId);
    try {
      const res = await fetch('/api/paypal/capture-order', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId }),
        signal: AbortSignal.timeout(45000),
      });
      const result = await res.json();
      if (!res.ok || result.status !== 'COMPLETED') {
        if (result.error === 'INSTRUMENT_DECLINED') { setPendingOrder(null); rememberPayment(null); }
        throw new Error(result.error || 'PAYMENT_NOT_COMPLETED');
      }
      onPaid();
      setPendingOrder(null);
      rememberPayment(null);
    } catch (error) {
      reportFailure((error as Error).message);
    } finally {
      busyRef.current = false;
      setProcessing(false);
    }
  }
  const captureRef = useRef(captureOrder);
  useEffect(() => { captureRef.current = captureOrder; });

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    async function initPayPal() {
      setSdkReady(false);
      setSdkFailed(false);
      setError('');
      try {
        const pending = sessionStorage.getItem(PENDING_PAYMENT_KEY);
        if (pending && /^[A-Z0-9]{10,32}$/.test(pending)) setPendingOrder(pending);
      } catch { /* Storage is optional. */ }
      try {
        const configRes = await fetch('/api/paypal/config', { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]) });
        const config = await configRes.json();
        if (!configRes.ok || !config.clientId) throw new Error('PAYPAL_UNAVAILABLE');
        await loadPayPalSdk(config.sdkUrl);
        if (cancelled) return;
        if (!window.paypal) throw new Error('SDK_UNAVAILABLE');
        const sdkInstance = await window.paypal.createInstance({ clientId: config.clientId, components: ['paypal-payments'] });
        const methods = await sdkInstance.findEligibleMethods({ currencyCode: 'USD' });
        if (!methods.isEligible('paypal')) throw new Error('PAYPAL_UNAVAILABLE');
        const paymentSession = await sdkInstance.createPayPalOneTimePaymentSession({
          onApprove: async ({ orderId }) => { if (!cancelled) await captureRef.current(orderId); },
          onCancel: () => { if (!cancelled) { busyRef.current = false; setProcessing(false); } },
          onError: () => {
            // The SDK also reports a refused order here, without the reason.
            if (!cancelled) { setError((shown) => shown || t('donate.error')); busyRef.current = false; setProcessing(false); }
          },
        });
        if (!cancelled) { sessionRef.current = paymentSession; setSdkReady(true); }
      } catch (error) {
        if (!cancelled) {
          setSdkFailed(true);
          setError(t((error as Error).message === 'PAYPAL_UNAVAILABLE' ? 'donate.unavailable' : 'errors.paypalLoad'));
        }
      }
    }
    void initPayPal();
    return () => { cancelled = true; controller.abort(); sessionRef.current = null; };
  }, [t, retry]);

  async function handleDonate() {
    if (busyRef.current) return;
    if (pendingOrder) {
      busyRef.current = true;
      setProcessing(true);
      setError('');
      await captureOrder(pendingOrder);
      return;
    }
    if (!sessionRef.current) return;
    const value = donationAmount(amount);
    if (!value) { setError(t('donate.invalidAmount')); return; }
    busyRef.current = true;
    setProcessing(true);
    setError('');
    try {
      const orderPromise = fetch('/api/paypal/create-order', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amount: value }), signal: AbortSignal.timeout(45000),
      }).then(async (res) => {
        const data = await res.json();
        if (!res.ok || !data.id) throw new Error(data.error || 'PAYPAL_REQUEST_FAILED');
        return { orderId: data.id as string };
      });
      // Attach a rejection handler immediately even if SDK.start fails synchronously.
      void orderPromise.catch((error: Error) => reportFailure(error.message));
      await sessionRef.current.start({ presentationMode: 'auto' }, orderPromise);
    } catch (error) {
      reportFailure((error as Error).message);
      busyRef.current = false;
      setProcessing(false);
    }
  }

  return { sdkReady, sdkFailed, pendingOrder, processing, error, donate: handleDonate, reload: () => setRetry((value) => value + 1) };
}
