import type { OnchainConfig } from './config';
import { padAddress } from './rpc';

/** keccak256("Transfer(address,address,uint256)") */
export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

export interface TransferLog {
  address: string;
  topics: string[];
  data: string;
  logIndex: string;
  blockNumber: string;
  transactionHash: string;
  removed?: boolean;
}

export interface Receipt {
  status: string;
  transactionHash: string;
  blockNumber: string;
  logs: TransferLog[];
}

export interface Donation {
  /** Ledger document id: chain, transaction and log position identify one credit. */
  id: string;
  chainId: number;
  txHash: string;
  logIndex: number;
  blockNumber: number;
  from: string;
  /** Integer string in 10^-6 USDC. Never a float. */
  amountAtomic: string;
}

/**
 * Read one log as a donation, or null if it is anything else.
 *
 * Checks the emitting contract, because anyone can deploy a token that calls
 * itself USDC and emits the same event. Drops zero-value transfers: USDC lets
 * any caller emit one from any address, and address-poisoning spam does. Drops
 * transfers from the wallet to itself, which bring in nothing.
 */
export function donationFromLog(
  log: TransferLog,
  chain: Pick<OnchainConfig, 'chainId' | 'tokenAddress' | 'recipient'>
): Donation | null {
  if (log.removed || log.address.toLowerCase() !== chain.tokenAddress.toLowerCase()) return null;
  if (log.topics.length !== 3 || log.topics[0] !== TRANSFER_TOPIC) return null;
  if (log.topics[2].toLowerCase() !== `0x${padAddress(chain.recipient)}`) return null;
  if (log.topics[1].toLowerCase() === log.topics[2].toLowerCase()) return null;
  const amount = BigInt(log.data);
  if (amount <= BigInt(0)) return null;

  const txHash = log.transactionHash.toLowerCase();
  const logIndex = Number(log.logIndex);
  return {
    id: `eip155-${chain.chainId}_${txHash}_${logIndex}`,
    chainId: chain.chainId,
    txHash,
    logIndex,
    blockNumber: Number(log.blockNumber),
    from: `0x${log.topics[1].slice(26).toLowerCase()}`,
    amountAtomic: amount.toString(),
  };
}

/**
 * Every donation inside one transaction.
 *
 * Reads the logs and ignores `tx.to`: with smart wallets, aggregators and batch
 * payouts the transaction is addressed to some other contract, which was true of
 * 7 out of 12 real USDC transfers sampled on Base.
 */
export function donationsInReceipt(
  receipt: Receipt,
  chain: Pick<OnchainConfig, 'chainId' | 'tokenAddress' | 'recipient'>
): Donation[] {
  if (receipt.status !== '0x1') return [];
  return receipt.logs.map((log) => donationFromLog(log, chain)).filter((d): d is Donation => d !== null);
}

/** `10000000` → `10.00`; keeps sub-cent digits when there are any. */
export function formatUsdc(atomic: string | bigint): string {
  const digits = BigInt(atomic).toString().padStart(7, '0');
  const fraction = digits.slice(-6).replace(/0{1,4}$/, '');
  return `${digits.slice(0, -6)}.${fraction}`;
}
