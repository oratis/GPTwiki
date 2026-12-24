'use client';

import { useState, useEffect } from 'react';
import Link from '@/components/LocaleLink';
import { Heart, DollarSign, CheckCircle } from 'lucide-react';
import { useI18n } from '@/lib/i18n/context';
import PayPalDonation from '@/components/donate/PayPalDonation';
import UsdcDonation from '@/components/donate/UsdcDonation';
import { usePayPalDonation } from '@/components/donate/usePayPalDonation';
import { fetchOnchainConfig, type PublicOnchainConfig } from '@/lib/onchain/browser';

const PRESET_AMOUNTS = [5, 10, 25, 50, 100];

export default function DonatePage() {
  const { t } = useI18n();
  const [amount, setAmount] = useState('10');
  const [customAmount, setCustomAmount] = useState('');
  const [thanks, setThanks] = useState<{ amount?: string; txUrl?: string } | null>(null);
  const [usdc, setUsdc] = useState<PublicOnchainConfig | null>(null);
  const [chosen, setChosen] = useState<'paypal' | 'usdc' | null>(null);

  const activeAmount = customAmount || amount;
  const paypal = usePayPalDonation(activeAmount, () => setThanks({}));

  // The security policy came with the document. Going back to this page after a
  // reload elsewhere can show it inside a document that never had the policy.
  useEffect(() => {
    const [loaded] = performance.getEntriesByType('navigation');
    if (loaded && !/\/donate\/?$/.test(new URL(loaded.name).pathname)) window.location.reload();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetchOnchainConfig(controller.signal).then((config) => {
      if (!controller.signal.aborted) setUsdc(config);
    });
    return () => controller.abort();
  }, []);

  // Until the donor picks one: PayPal, unless it is down and has no payment of
  // theirs left to confirm.
  const method = !usdc ? 'paypal' : chosen ?? (paypal.sdkFailed && !paypal.pendingOrder ? 'usdc' : 'paypal');
  const amountLocked = paypal.processing || (method === 'paypal' && Boolean(paypal.pendingOrder));

  if (thanks) {
    return (
      <div className="flex min-h-[calc(100vh-4rem)] items-center justify-center px-4">
        <div className="w-full max-w-md text-center">
          <div className="mx-auto mb-6 flex h-20 w-20 items-center justify-center rounded-full bg-green-100">
            <CheckCircle className="h-10 w-10 text-green-600" />
          </div>
          <h1 className="mb-3 text-3xl font-bold text-gray-900">{t('donate.thankYou')}</h1>
          <p className="mb-6 text-gray-600">{t('donate.thankYouMsg')}</p>
          {thanks.amount && (
            <p className="mb-6 text-sm text-gray-600">
              {t('donate.usdc.received', { amount: thanks.amount })}
              {' · '}
              <a href={thanks.txUrl} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline">
                {t('donate.usdc.viewTx')}
              </a>
            </p>
          )}
          <Link
            href="/"
            className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-6 py-3 text-sm font-medium text-white hover:bg-blue-700"
          >
            {t('common.backHome')}
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-[calc(100vh-4rem)] items-center justify-center px-4 py-12">
      <div className="w-full max-w-lg">
        {/* Header */}
        <div className="mb-8 text-center">
          <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-pink-100">
            <Heart className="h-8 w-8 text-pink-600" />
          </div>
          <h1 className="mb-2 text-3xl font-bold text-gray-900">{t('donate.title')}</h1>
          <p className="text-gray-600">{t('donate.subtitle')}</p>
        </div>

        {/* Donation card */}
        <div className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
          {usdc && (
            <div role="group" aria-label={t('donate.method')} className="mb-6 grid grid-cols-2 gap-2">
              {(['paypal', 'usdc'] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  disabled={paypal.processing}
                  aria-pressed={method === option}
                  onClick={() => setChosen(option)}
                  className={`rounded-xl border-2 py-3 text-sm font-semibold transition-all disabled:opacity-50 ${
                    method === option
                      ? 'border-blue-500 bg-blue-50 text-blue-700'
                      : 'border-gray-200 bg-white text-gray-700 hover:border-gray-300'
                  }`}
                >
                  {option === 'paypal' ? 'PayPal' : `USDC (${usdc.networkName})`}
                </button>
              ))}
            </div>
          )}

          {/* Preset amounts */}
          <div className="mb-6">
            <label className="mb-3 block text-sm font-medium text-gray-700">
              {t('donate.selectAmount')}
            </label>
            <div className="grid grid-cols-5 gap-2">
              {PRESET_AMOUNTS.map((preset) => (
                <button
                  key={preset}
                  disabled={amountLocked}
                  aria-pressed={activeAmount === String(preset) && !customAmount}
                  onClick={() => {
                    setAmount(String(preset));
                    setCustomAmount('');
                  }}
                  className={`rounded-xl border-2 py-3 text-sm font-semibold transition-all ${
                    activeAmount === String(preset) && !customAmount
                      ? 'border-blue-500 bg-blue-50 text-blue-700'
                      : 'border-gray-200 bg-white text-gray-700 hover:border-gray-300'
                  }`}
                >
                  ${preset}
                </button>
              ))}
            </div>
          </div>

          {/* Custom amount */}
          <div className="mb-6">
            <label htmlFor="donation-amount" className="mb-2 block text-sm font-medium text-gray-700">
              {t('donate.customAmount')}
            </label>
            <div className="relative">
              <DollarSign className="absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-gray-400" />
              <input
                id="donation-amount"
                disabled={amountLocked}
                type="number"
                min="1"
                max="10000"
                step="0.01"
                value={customAmount}
                onChange={(e) => setCustomAmount(e.target.value)}
                placeholder={t('donate.enterAmount')}
                className="w-full rounded-xl border border-gray-300 py-3 pl-10 pr-4 text-lg font-medium text-gray-900 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
              />
            </div>
          </div>

          {method === 'usdc' && usdc ? (
            <>
              {!chosen && paypal.error && (
                <p role="status" className="mb-4 rounded-lg bg-gray-100 px-4 py-3 text-sm text-gray-700">{paypal.error}</p>
              )}
              <UsdcDonation config={usdc} amount={activeAmount} onReceived={setThanks} />
            </>
          ) : (
            <PayPalDonation paypal={paypal} amount={activeAmount} />
          )}
        </div>

        {/* Why donate */}
        <div className="mt-8 rounded-2xl bg-gray-50 p-6">
          <h3 className="mb-3 text-sm font-semibold text-gray-900">{t('donate.whyTitle')}</h3>
          <ul className="space-y-2 text-sm text-gray-600">
            <li className="flex items-start gap-2">
              <span className="mt-0.5 text-blue-500">&#10003;</span>
              {t('donate.reason1')}
            </li>
            <li className="flex items-start gap-2">
              <span className="mt-0.5 text-blue-500">&#10003;</span>
              {t('donate.reason2')}
            </li>
            <li className="flex items-start gap-2">
              <span className="mt-0.5 text-blue-500">&#10003;</span>
              {t('donate.reason3')}
            </li>
          </ul>
        </div>
      </div>
    </div>
  );
}
