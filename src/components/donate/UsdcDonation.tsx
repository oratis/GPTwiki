'use client';

import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, Copy, Loader2 } from 'lucide-react';
import { useI18n } from '@/lib/i18n/context';
import { donationAmount } from '@/lib/paypal/amount';
import { confirmDonation, paymentUri, txHashFrom, usdcAtomic, type PublicOnchainConfig } from '@/lib/onchain/browser';
import QrCode from './QrCode';

interface Props {
  config: PublicOnchainConfig;
  amount: string;
  onReceived: (donation: { amount: string; txUrl: string }) => void;
}

export default function UsdcDonation({ config, amount, onReceived }: Props) {
  const { t } = useI18n();
  // The bare address is the default because every wallet can read it. Support
  // for requests that carry an amount varies and has not been tested.
  const [withAmount, setWithAmount] = useState(false);
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [hash, setHash] = useState('');
  const [checking, setChecking] = useState(false);
  const [messageKey, setMessageKey] = useState('');
  const checkRef = useRef<AbortController | null>(null);
  useEffect(() => () => checkRef.current?.abort(), []);

  const network = config.networkName;
  const value = donationAmount(amount);
  const atomic = usdcAtomic(amount);
  const showAmountQr = withAmount && atomic !== null;

  async function copyAddress() {
    try {
      await navigator.clipboard.writeText(config.recipient);
      setCopy('copied');
    } catch {
      setCopy('failed');
    }
  }

  async function check(event: React.FormEvent) {
    event.preventDefault();
    const txHash = txHashFrom(hash);
    if (!txHash) { setMessageKey('donate.usdc.invalidHash'); return; }
    const controller = new AbortController();
    checkRef.current = controller;
    setMessageKey('');
    setChecking(true);
    const outcome = await confirmDonation(txHash, controller.signal);
    if (controller.signal.aborted) return;
    setChecking(false);
    if (outcome.kind === 'received') onReceived({ amount: outcome.amount, txUrl: config.explorerTxUrl + outcome.txHash });
    else setMessageKey(outcome.kind === 'pending' ? 'donate.usdc.pending' : outcome.messageKey);
  }

  return (
    <div>
      {config.network !== 'base' && (
        <p role="alert" className="mb-4 rounded-lg border-2 border-dashed border-purple-400 bg-purple-50 px-4 py-3 text-sm font-semibold text-purple-900">
          {t('donate.usdc.testnet')}
        </p>
      )}

      {value ? (
        <p className="mb-4 text-sm text-gray-700">
          {t('donate.usdc.send', { amount: value.replace(/\.00$/, ''), network })}
        </p>
      ) : (
        <p role="alert" className="mb-4 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700">{t('donate.invalidAmount')}</p>
      )}

      <p className="mb-1 text-sm font-medium text-gray-700">{t('donate.usdc.address')}</p>
      <code dir="ltr" data-testid="usdc-recipient" className="mb-2 block select-all break-all rounded-lg bg-gray-100 px-3 py-2.5 text-sm text-gray-900">
        {config.recipient}
      </code>
      <button
        type="button"
        onClick={copyAddress}
        className="flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 py-3 text-sm font-semibold text-white transition-colors hover:bg-blue-700"
      >
        {copy === 'copied' ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
        <span aria-live="polite">{t(copy === 'copied' ? 'donate.usdc.copied' : 'donate.usdc.copy')}</span>
      </button>
      {copy === 'failed' && <p role="alert" className="mt-2 text-sm text-red-700">{t('donate.usdc.copyFailed')}</p>}

      <p className="mt-4 flex items-start gap-2 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
        <span>{t('donate.usdc.warning', { network })}</span>
      </p>

      <div className="mt-6 flex flex-col items-center">
        <div className="mb-3 flex gap-1 rounded-lg bg-gray-100 p-1 text-xs font-medium">
          {[false, true].map((option) => (
            <button
              key={String(option)}
              type="button"
              aria-pressed={showAmountQr === option}
              disabled={option && atomic === null}
              onClick={() => setWithAmount(option)}
              className={`rounded-md px-3 py-1.5 transition-colors disabled:opacity-50 ${showAmountQr === option ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-600'}`}
            >
              {t(option ? 'donate.usdc.qrAmount' : 'donate.usdc.qrAddress')}
            </button>
          ))}
        </div>
        <QrCode
          value={showAmountQr ? paymentUri(config, atomic) : config.recipient}
          label={t(showAmountQr ? 'donate.usdc.qrAmount' : 'donate.usdc.qrAddress')}
        />
        <p className="mt-2 max-w-xs text-center text-xs text-gray-500">
          {showAmountQr ? t('donate.usdc.qrAmountHint') : t('donate.usdc.qrAddressHint', { network })}
        </p>
      </div>

      <form onSubmit={check} className="mt-6 border-t border-gray-200 pt-5">
        <label htmlFor="usdc-tx-hash" className="mb-1 block text-sm font-medium text-gray-700">{t('donate.usdc.hashLabel')}</label>
        <p id="usdc-tx-help" className="mb-2 text-xs text-gray-500">{t('donate.usdc.hashHelp')}</p>
        <div className="flex gap-2">
          <input
            id="usdc-tx-hash"
            dir="ltr"
            value={hash}
            onChange={(event) => setHash(event.target.value)}
            disabled={checking}
            aria-describedby="usdc-tx-help"
            autoComplete="off"
            spellCheck={false}
            placeholder="0x…"
            className="min-w-0 flex-1 rounded-xl border border-gray-300 px-3 py-2.5 text-sm text-gray-900 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
          />
          <button
            type="submit"
            disabled={checking || !hash.trim()}
            className="flex shrink-0 items-center gap-2 rounded-xl border border-gray-300 px-4 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 disabled:opacity-50"
          >
            {checking && <Loader2 className="h-4 w-4 animate-spin" />}
            {t(checking ? 'donate.usdc.checking' : 'donate.usdc.check')}
          </button>
        </div>
        {messageKey && (
          <p role="alert" className={`mt-3 rounded-lg px-4 py-3 text-sm ${messageKey === 'donate.usdc.pending' || messageKey === 'donate.usdc.checkUnavailable' ? 'bg-amber-50 text-amber-900' : 'bg-red-50 text-red-700'}`}>
            {t(messageKey, { network })}
          </p>
        )}
      </form>
    </div>
  );
}
