/**
 * Record USDC donations that reached the wallet without the site being told,
 * and mark earlier ones final. The logic and its reasoning are in
 * `src/lib/onchain/reconcile.ts`; this file only wires it to Firestore.
 *
 * Reads the same ONCHAIN_* variables as the app. In GitHub Actions they come
 * from repository settings and NOT from Cloud Run, so that switching the feature
 * off on the site does not stop this: a published address can receive money
 * forever.
 *
 * Exits non-zero when a person is needed. This repo's Actions logs are public,
 * so it prints ledger ids and counts, never a sender or an RPC URL.
 *
 * Usage:
 *   npx tsx scripts/reconcile-onchain-donations.ts                  # dry run
 *   npx tsx scripts/reconcile-onchain-donations.ts --apply
 *   npx tsx scripts/reconcile-onchain-donations.ts --apply --from-block=39000000
 */
import { config as loadEnv } from 'dotenv';
import { applicationDefault, cert, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { onchainConfig } from '../src/lib/onchain/config';
import { recordDonation } from '../src/lib/onchain/ledger';
import { reconcile, type Cursor, type ReconcileStore } from '../src/lib/onchain/reconcile';
import { createRpc } from '../src/lib/onchain/rpc';
import { createSanctionsCheck } from '../src/lib/onchain/sanctions';

loadEnv({ path: '.env.local' });

const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
function numArg(name: string): number | undefined {
  const raw = args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`--${name} must be a positive integer`);
  return value;
}

/** 24 hours at Base's measured 0.2 s per block. */
const DEFAULT_LOOKBACK = 432_000;

function initFirebase() {
  const projectId = process.env.FIREBASE_PROJECT_ID || 'gptwiki';
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n');
  const credential = clientEmail && privateKey ? cert({ projectId, clientEmail, privateKey }) : applicationDefault();
  return initializeApp({ credential, projectId });
}

async function main(): Promise<void> {
  const config = onchainConfig();
  const db = getFirestore(initFirebase());
  const donations = db.collection('donations');
  // Keyed by address: a new wallet needs its own scan and its own balance.
  const cursorRef = db.collection('meta').doc(`onchainCursor_${config.chainId}_${config.recipient.toLowerCase()}`);

  const store: ReconcileStore = {
    async readCursor() {
      const snap = await cursorRef.get();
      return snap.exists ? { block: snap.get('block'), balance: snap.get('balance') } as Cursor : null;
    },
    async writeCursor(cursor) {
      if (APPLY) await cursorRef.set({ ...cursor, updatedAt: Date.now() });
    },
    async recordFinalized(donation, blockTime, sanctioned) {
      if (!APPLY) return !(await donations.doc(donation.id).get()).exists;
      const { created } = await recordDonation(db, donation, 'finalized', { blockTime, sanctioned });
      return created;
    },
    async listIncluded() {
      const snap = await donations.where('status', '==', 'included').get();
      return snap.docs
        // Rows from another network stay out of this network's run.
        .filter((doc) => doc.id.startsWith(`eip155-${config.chainId}_`))
        .map((doc) => ({ id: doc.id, txHash: doc.get('txHash'), blockNumber: doc.get('blockNumber') }));
    },
    async markFinalized(id, blockTime, sanctioned) {
      if (APPLY) await donations.doc(id).update({ status: 'finalized', finalizedAt: Date.now(), blockTime, sanctioned });
    },
  };

  console.log(`▸ reconciling USDC donations on ${config.networkName}${APPLY ? '' : ' (DRY RUN)'}`);
  const report = await reconcile(config, createRpc(config.rpcUrls), store, {
    fromBlock: numArg('from-block'),
    lookbackBlocks: DEFAULT_LOOKBACK,
    pageSize: numArg('page-size') ?? 2_000,
    segmentSize: 50_000,
    isSanctioned: createSanctionsCheck(),
  });

  console.log(`  blocks ${report.scannedFrom}-${report.scannedTo}: ${report.recorded} new, ${report.finalized} finalized`);
  if (report.unexplainedStartingBalance) {
    console.warn(
      `::warning::First run found a balance of ${report.unexplainedStartingBalance} atomic USDC from before block ` +
        `${report.scannedFrom}. If any of it was donated, delete the cursor and rerun with --from-block.`
    );
  }
  for (const id of report.missing) {
    console.error(`::error::${id} was confirmed earlier but is not in finalized blocks. Check it by hand.`);
  }
  for (const id of report.sanctioned) {
    console.error(`::error::${id} needs compliance review. Do not move or refund it; see docs/web3-payments-plan.md §6.`);
  }
  if (report.missing.length || report.sanctioned.length) process.exitCode = 1;
}

main().catch((error) => {
  // Never the whole error object: a fetch failure can carry the RPC URL.
  console.error(`::error::${error instanceof Error ? error.message : 'Reconcile failed'}`);
  process.exitCode = 1;
});
