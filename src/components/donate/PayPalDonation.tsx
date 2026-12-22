'use client';

import { Coffee, Loader2 } from 'lucide-react';
import { useI18n } from '@/lib/i18n/context';
import type { usePayPalDonation } from './usePayPalDonation';

interface Props {
  paypal: ReturnType<typeof usePayPalDonation>;
  amount: string;
}

export default function PayPalDonation({ paypal, amount }: Props) {
  const { t } = useI18n();
  const { sdkReady, sdkFailed, pendingOrder, processing, error, donate, reload } = paypal;

  return (
    <>
      {/* Error message */}
      {error && (
        <div role="alert" className="mb-4 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700">
          {error}
        </div>
      )}

      {sdkFailed && !pendingOrder && (
        <button onClick={reload} className="mb-4 w-full rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700">
          {t('donate.retry')}
        </button>
      )}
      {/* Donate button */}
      <button
        onClick={donate}
        disabled={processing || (!pendingOrder && (!sdkReady || !amount))}
        className="flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 py-4 text-lg font-semibold text-white shadow-lg hover:from-blue-700 hover:to-indigo-700 disabled:opacity-50 transition-all"
      >
        {processing ? (
          <>
            <Loader2 className="h-5 w-5 animate-spin" />
            {t('donate.processing')}
          </>
        ) : pendingOrder ? (
          t('donate.confirmPayment')
        ) : sdkFailed ? (
          t('donate.unavailableShort')
        ) : !sdkReady ? (
          <>
            <Loader2 className="h-5 w-5 animate-spin" />
            {t('donate.loading')}
          </>
        ) : (
          <>
            <Coffee className="h-5 w-5" />
            {t('donate.donateBtn', { amount })}
          </>
        )}
      </button>

      {/* PayPal badge */}
      <p className="mt-4 text-center text-xs text-gray-400">
        {t('donate.poweredBy')}
      </p>
    </>
  );
}
