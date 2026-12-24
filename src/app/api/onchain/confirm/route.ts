import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/firebase';
import { checkRateLimit, getClientId, rateLimited } from '@/lib/rate-limit';
import { OnchainError, onchainAllowedFor, onchainConfig, onchainFailure } from '@/lib/onchain/config';
import { recordDonation } from '@/lib/onchain/ledger';
import { createRpc } from '@/lib/onchain/rpc';
import { donationsInReceipt, formatUsdc, type Receipt } from '@/lib/onchain/transfers';

/**
 * Look up one transaction and record any USDC it sent to the donation address.
 *
 * A courtesy for the donor, not the system of record: the money has already
 * moved, and `scripts/reconcile-onchain-donations.ts` finds it whether or not
 * anyone calls this. Transaction hashes are public, so a hash proves nothing
 * about who is asking. Never grant anything of value from this endpoint.
 */
export async function POST(req: NextRequest) {
  const rl = checkRateLimit({ key: `onchain-confirm:${getClientId(req)}`, max: 20, windowSec: 60 });
  if (!rl.ok) return rateLimited(rl);

  try {
    if (!onchainAllowedFor(req.headers)) throw new OnchainError('ONCHAIN_UNAVAILABLE');
    const config = onchainConfig();

    const body = await req.json().catch(() => null);
    const txHash = typeof body?.txHash === 'string' ? body.txHash.trim().toLowerCase() : '';
    if (!/^0x[0-9a-f]{64}$/.test(txHash)) throw new OnchainError('INVALID_TX_HASH', 400);

    // Shared by all callers: a request that skips Cloudflare can invent a new
    // client id every time, and each one would cost an RPC call.
    const all = checkRateLimit({ key: 'onchain-confirm', max: 120, windowSec: 60 });
    if (!all.ok) return rateLimited(all);

    const receipt = await createRpc(config.rpcUrls)<Receipt | null>('eth_getTransactionReceipt', [txHash]);
    if (!receipt) return NextResponse.json({ status: 'pending' }, { status: 202 });
    if (receipt.status !== '0x1') throw new OnchainError('TRANSACTION_FAILED', 422);

    const donations = donationsInReceipt(receipt, config);
    if (donations.length === 0) throw new OnchainError('TRANSFER_NOT_FOUND', 422);

    // Written before the reply, unlike the PayPal ledger: a thank-you page that
    // outlives a failed write is how a donation goes missing.
    const recorded = await Promise.all(donations.map((donation) => recordDonation(db, donation, 'included')));
    const total = donations.reduce((sum, donation) => sum + BigInt(donation.amountAtomic), BigInt(0));
    return NextResponse.json({
      status: recorded.every((entry) => entry.status === 'finalized') ? 'finalized' : 'included',
      amount: formatUsdc(total),
      currency: 'USDC',
      txHash,
    });
  } catch (error) {
    if (!(error instanceof OnchainError)) console.error('Onchain confirmation failed:', error);
    const failure = onchainFailure(error);
    return NextResponse.json(failure.body, { status: failure.status });
  }
}
