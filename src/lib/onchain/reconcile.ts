import type { OnchainConfig } from './config';
import { padAddress, toHex, type RpcCall } from './rpc';
import { TRANSFER_TOPIC, donationFromLog, donationsInReceipt, type Donation, type Receipt, type TransferLog } from './transfers';

/**
 * Finds every USDC donation the site was never told about.
 *
 * A donor's wallet sends the money directly, so the server can miss a payment
 * entirely: nobody pastes the hash, the tab closes, the function is restarted.
 * This walks finalized blocks from a stored cursor and is the system of record.
 *
 * It is built to fail loudly. A log query that wrongly returns nothing looks
 * exactly like a quiet hour, so each segment is checked against the token
 * balance, and the cursor does not move until the two agree.
 */
export interface Cursor {
  /** Last block fully accounted for. */
  block: number;
  /** The recipient's USDC balance at the end of `block`, as an integer string. */
  balance: string;
}

/** The storage this needs. The script backs it with Firestore, tests with a Map. */
export interface ReconcileStore {
  readCursor(): Promise<Cursor | null>;
  writeCursor(cursor: Cursor): Promise<void>;
  /** Append as finalized. Returns false when the row was already there. */
  recordFinalized(donation: Donation, blockTime: number, sanctioned: boolean): Promise<boolean>;
  /** Rows the confirm endpoint wrote that are still waiting for finality. */
  listIncluded(): Promise<{ id: string; txHash: string; blockNumber: number }[]>;
  markFinalized(id: string, blockTime: number, sanctioned: boolean): Promise<void>;
}

export interface ReconcileOptions {
  /** First block to scan when there is no cursor yet. */
  fromBlock?: number;
  /** How far back a first run looks when `fromBlock` is absent. */
  lookbackBlocks: number;
  /** Blocks per eth_getLogs call. Halved when retries fail, since providers cap this differently. */
  pageSize: number;
  /** Pause before the first retry of a failed RPC call; it doubles each time. Defaults to 2 s. */
  retryDelayMs?: number;
  /** Blocks between balance checks, which is also how often the cursor moves. */
  segmentSize: number;
  /** Returns true for a sanctioned sender. Only called when there is something to check. */
  isSanctioned: (address: string) => Promise<boolean>;
  /**
   * Called the moment a sanctioned sender is found. The report is lost when a later
   * step fails, and the next run starts past that block, so it cannot be the only alert.
   */
  onSanctioned?: (id: string) => void;
}

export interface ReconcileReport {
  scannedFrom: number;
  scannedTo: number;
  recorded: number;
  finalized: number;
  /** Ledger ids whose sender is on the sanctions list. A person has to handle these. */
  sanctioned: string[];
  /** Rows confirmed earlier that finalized blocks do not contain. Never auto-edited. */
  missing: string[];
  /** Balance already present at the start of a first run, so not explained by the ledger. */
  unexplainedStartingBalance: string | null;
}

export class ReconcileError extends Error {}

const RETRIES = 3;

/** Wait out a short rate limit. Public endpoints refuse calls for seconds at a time. */
function patient(rpc: RpcCall, delayMs: number): RpcCall {
  return async function call<T>(method: string, params: unknown[]): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await rpc<T>(method, params);
      } catch (error) {
        if (attempt >= RETRIES) throw error;
        await new Promise((resolve) => setTimeout(resolve, delayMs * 2 ** attempt));
      }
    }
  };
}

/** `page.size` is shared by the whole run, so a provider's range limit is learned once. */
async function getLogs(
  rpc: RpcCall, filter: Record<string, unknown>, from: number, to: number, page: { size: number }
): Promise<TransferLog[]> {
  const logs: TransferLog[] = [];
  let start = from;
  while (start <= to) {
    const end = Math.min(to, start + page.size - 1);
    try {
      logs.push(...await rpc<TransferLog[]>('eth_getLogs', [{ ...filter, fromBlock: toHex(start), toBlock: toHex(end) }]));
      start = end + 1;
    } catch (error) {
      // Waiting did not help, so assume the range is too wide. Providers have no
      // common code for that. Never ask for less sooner: smaller queries mean more
      // of them, which makes a rate limit worse.
      if (page.size <= 1) throw error;
      page.size = Math.floor(page.size / 2);
    }
  }
  return logs;
}

async function balanceAt(rpc: RpcCall, config: OnchainConfig, block: number): Promise<bigint> {
  // balanceOf(address)
  const data = `0x70a08231${padAddress(config.recipient)}`;
  return BigInt(await rpc<string>('eth_call', [{ to: config.tokenAddress, data }, toHex(block)]));
}

async function blockTime(rpc: RpcCall, block: number): Promise<number> {
  const result = await rpc<{ timestamp: string } | null>('eth_getBlockByNumber', [toHex(block), false]);
  if (!result) throw new ReconcileError(`Block ${block} is not available from this RPC`);
  return Number(result.timestamp) * 1000;
}

export async function reconcile(
  config: OnchainConfig,
  impatientRpc: RpcCall,
  store: ReconcileStore,
  options: ReconcileOptions
): Promise<ReconcileReport> {
  const rpc = patient(impatientRpc, options.retryDelayMs ?? 2_000);
  const page = { size: options.pageSize };
  // An RPC URL for another chain would find no donations and report success.
  const chainId = Number(await rpc<string>('eth_chainId', []));
  if (chainId !== config.chainId) throw new ReconcileError(`RPC is on chain ${chainId}, expected ${config.chainId}`);

  const head = await rpc<{ number: string } | null>('eth_getBlockByNumber', ['finalized', false]);
  if (!head) throw new ReconcileError('RPC does not report a finalized block');
  const finalized = Number(head.number);

  let cursor = await store.readCursor();
  let unexplainedStartingBalance: string | null = null;
  if (!cursor) {
    const first = Math.max(1, options.fromBlock ?? finalized - options.lookbackBlocks);
    const balance = await balanceAt(rpc, config, first - 1);
    if (balance > BigInt(0)) unexplainedStartingBalance = balance.toString();
    cursor = { block: first - 1, balance: balance.toString() };
  }

  const report: ReconcileReport = {
    scannedFrom: cursor.block + 1, scannedTo: cursor.block,
    recorded: 0, finalized: 0, sanctioned: [], missing: [], unexplainedStartingBalance,
  };

  const flag = (id: string) => {
    if (report.sanctioned.includes(id)) return;
    report.sanctioned.push(id);
    options.onSanctioned?.(id);
  };
  // One lookup per block, however many tiny transfers someone packs into it.
  const times = new Map<number, number>();
  const timeOf = async (block: number) => {
    const time = times.get(block) ?? await blockTime(rpc, block);
    times.set(block, time);
    return time;
  };

  const recipientTopic = `0x${padAddress(config.recipient)}`;
  while (cursor.block < finalized) {
    const from = cursor.block + 1;
    const to = Math.min(finalized, cursor.block + options.segmentSize);
    const base = { address: config.tokenAddress };
    const incoming = await getLogs(rpc, { ...base, topics: [TRANSFER_TOPIC, null, recipientTopic] }, from, to, page);
    const outgoing = await getLogs(rpc, { ...base, topics: [TRANSFER_TOPIC, recipientTopic] }, from, to, page);

    const donations = incoming.map((log) => donationFromLog(log, config)).filter((d): d is Donation => d !== null);
    for (const donation of donations) {
      const sanctioned = await options.isSanctioned(donation.from);
      if (sanctioned) flag(donation.id);
      if (await store.recordFinalized(donation, await timeOf(donation.blockNumber), sanctioned)) report.recorded++;
    }

    // Rows are saved before this check on purpose. They are correct on their
    // own; what is in doubt is whether there should have been more of them.
    const sum = (logs: TransferLog[]) => logs.reduce((total, log) => total + BigInt(log.data), BigInt(0));
    const expected: bigint = BigInt(cursor.balance) + sum(incoming) - sum(outgoing);
    const actual: bigint = await balanceAt(rpc, config, to);
    if (expected !== actual) {
      throw new ReconcileError(
        `Balance mismatch over blocks ${from}-${to}: logs explain ${expected}, chain says ${actual}. ` +
          'The RPC probably dropped logs. The cursor was not moved, so the next run rescans this range.'
      );
    }

    cursor = { block: to, balance: actual.toString() };
    await store.writeCursor(cursor);
    report.scannedTo = to;
  }

  for (const row of await store.listIncluded()) {
    if (row.blockNumber > cursor.block) continue;
    const receipt = await rpc<Receipt | null>('eth_getTransactionReceipt', [row.txHash]);
    const match = receipt && Number(receipt.blockNumber) <= cursor.block
      ? donationsInReceipt(receipt, config).find((donation) => donation.id === row.id)
      : undefined;
    if (!match) {
      report.missing.push(row.id);
      continue;
    }
    const sanctioned = await options.isSanctioned(match.from);
    if (sanctioned) flag(row.id);
    await store.markFinalized(row.id, await timeOf(match.blockNumber), sanctioned);
    report.finalized++;
  }

  return report;
}
