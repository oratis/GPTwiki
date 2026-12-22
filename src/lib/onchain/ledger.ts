import type { Firestore } from 'firebase-admin/firestore';
import { formatUsdc, type Donation } from './transfers';

export type DonationStatus = 'included' | 'finalized';

/** Firestore's gRPC code for a `create()` on a document that already exists. */
const ALREADY_EXISTS = 6;

/**
 * Append a donation to the shared `donations` ledger, once.
 *
 * `create()` rather than `set()`: the confirm endpoint and the reconcile job
 * race for the same document by design, and the loser must not overwrite it.
 * PayPal rows have no `provider`, so a missing value means PayPal.
 *
 * The sender is stored for compliance review only. It is never joined to a user
 * account, because the chain is public and that link would expose the donor's
 * whole wallet history.
 */
export async function recordDonation(
  db: Firestore,
  donation: Donation,
  status: DonationStatus,
  extra: { blockTime?: number; sanctioned?: boolean } = {}
): Promise<{ created: boolean; status: DonationStatus }> {
  const { id, ...fields } = donation;
  const ref = db.collection('donations').doc(id);
  const now = Date.now();
  try {
    await ref.create({
      provider: 'usdc-base',
      ...fields,
      amount: formatUsdc(donation.amountAtomic),
      currency: 'USDC',
      status,
      createdAt: now,
      ...(status === 'finalized' ? { finalizedAt: now } : {}),
      ...extra,
    });
    return { created: true, status };
  } catch (error) {
    if ((error as { code?: number }).code !== ALREADY_EXISTS) throw error;
    const existing = await ref.get();
    return { created: false, status: (existing.get('status') as DonationStatus) ?? status };
  }
}
