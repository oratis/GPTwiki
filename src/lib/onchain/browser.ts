import { donationAmount } from '@/lib/paypal/amount';
import type { publicOnchainConfig } from './config';

/** Client half of the USDC donation panel. No wallet, no keys, no SDK. */
export type PublicOnchainConfig = ReturnType<typeof publicOnchainConfig>;

/** What the server offers this visitor, or null to show no USDC option at all. */
export async function fetchOnchainConfig(signal: AbortSignal): Promise<PublicOnchainConfig | null> {
  try {
    const response = await fetch('/api/onchain/config', { signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]) });
    if (!response.ok) return null;
    const config = await response.json();
    // A half-broken reply must not put a half-broken address in front of a donor.
    return /^0x[0-9a-fA-F]{40}$/.test(config?.recipient) && config.token === 'USDC' ? config : null;
  } catch {
    return null;
  }
}

/** Dollars to USDC's 6-decimal units, on strings: 0.1 + 0.2 has no place here. */
export function usdcAtomic(value: string): string | null {
  const amount = donationAmount(value);
  if (!amount) return null;
  const [whole, cents] = amount.split('.');
  return BigInt(whole + cents.padEnd(6, '0')).toString();
}

/** EIP-681 request for a USDC transfer with network and amount filled in. */
export function paymentUri(config: PublicOnchainConfig, atomicAmount: string): string {
  return `ethereum:${config.tokenAddress}@${config.chainId}/transfer?address=${config.recipient}&uint256=${atomicAmount}`;
}

/** Donors paste explorer links as often as bare hashes. */
export function txHashFrom(text: string): string | null {
  return /(?:^|[^0-9a-zA-Z])(0x[0-9a-fA-F]{64})(?![0-9a-zA-Z])/.exec(text)?.[1].toLowerCase() ?? null;
}

export type ConfirmOutcome =
  | { kind: 'received'; amount: string; txHash: string }
  | { kind: 'pending' }
  | { kind: 'error'; messageKey: string };

export function confirmOutcome(status: number, body: { status?: string; error?: string; amount?: string; txHash?: string } | null): ConfirmOutcome {
  if (status === 200 && body?.amount && body.txHash) return { kind: 'received', amount: body.amount, txHash: body.txHash };
  if (status === 202) return { kind: 'pending' };
  if (body?.error === 'INVALID_TX_HASH') return { kind: 'error', messageKey: 'donate.usdc.invalidHash' };
  if (body?.error === 'TRANSFER_NOT_FOUND') return { kind: 'error', messageKey: 'donate.usdc.notFound' };
  if (body?.error === 'TRANSACTION_FAILED') return { kind: 'error', messageKey: 'donate.usdc.failed' };
  // Rate limit, RPC outage, lost connection: says nothing about the money.
  return { kind: 'error', messageKey: 'donate.usdc.checkUnavailable' };
}

export const RETRY_DELAYS_MS = [2000, 3000, 5000, 8000, 12000];

/** Ask about one transaction, waiting a bounded time for it to be mined. */
export async function confirmDonation(txHash: string, signal: AbortSignal, delays = RETRY_DELAYS_MS): Promise<ConfirmOutcome> {
  for (let attempt = 0; ; attempt++) {
    let outcome: ConfirmOutcome;
    try {
      const response = await fetch('/api/onchain/confirm', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ txHash }), signal: AbortSignal.any([signal, AbortSignal.timeout(45000)]),
      });
      outcome = confirmOutcome(response.status, await response.json().catch(() => null));
    } catch {
      outcome = confirmOutcome(0, null);
    }
    if (outcome.kind !== 'pending' || attempt >= delays.length || signal.aborted) return outcome;
    await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    if (signal.aborted) return outcome;
  }
}
