import { OnchainError } from './config';

/** Calls one JSON-RPC method. Injected everywhere so tests never touch a network. */
export type RpcCall = <T>(method: string, params: unknown[]) => Promise<T>;

const TIMEOUT_MS = 10_000;

/**
 * A JSON-RPC client over plain `fetch`, trying each URL in order.
 *
 * No SDK on purpose: four read-only methods do not justify a dependency tree in
 * a build that is gated on `npm audit`. Errors are logged by host only, because
 * provider URLs carry the API key in the path.
 */
export function createRpc(urls: string[]): RpcCall {
  return async function rpc<T>(method: string, params: unknown[]): Promise<T> {
    for (const url of urls) {
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          cache: 'no-store',
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        const body = await response.json();
        // `result: null` is a real answer (an unknown transaction), so only a
        // missing `result` counts as a failure.
        if (body.error || body.result === undefined) {
          throw new Error(`rpc error ${body.error?.code ?? response.status}`);
        }
        return body.result as T;
      } catch (error) {
        const reason = error instanceof Error ? error.name === 'Error' ? error.message : error.name : 'unknown';
        console.error('Onchain RPC failed', { host: new URL(url).host, method, reason });
      }
    }
    throw new OnchainError('RPC_UNAVAILABLE', 502);
  };
}

export const toHex = (value: number | bigint) => `0x${value.toString(16)}`;

/** A 20-byte address left-padded to a 32-byte topic or call argument. */
export const padAddress = (address: string) => address.slice(2).toLowerCase().padStart(64, '0');
