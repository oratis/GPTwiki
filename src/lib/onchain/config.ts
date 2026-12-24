/**
 * Runtime configuration for direct USDC donations on Base.
 *
 * There is deliberately no default recipient. This is a public MIT repo, and a
 * hardcoded address would send every fork's donations to this site's wallet.
 * Unset means the feature is off, the same posture as `platform-owner.ts`.
 *
 * Nothing here is a secret except the RPC URLs, which usually embed an API key
 * and so must never reach a response body or a log line.
 */
export type OnchainNetwork = 'base' | 'base-sepolia';

export class OnchainError extends Error {
  constructor(public code: string, public status = 503) {
    super(code);
  }
}

/** USDC addresses as published by Circle: developers.circle.com/stablecoins/usdc-contract-addresses */
const NETWORKS = {
  base: {
    networkName: 'Base',
    chainId: 8453,
    tokenAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    explorerTxUrl: 'https://basescan.org/tx/',
  },
  'base-sepolia': {
    networkName: 'Base Sepolia (testnet)',
    chainId: 84532,
    tokenAddress: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
    explorerTxUrl: 'https://sepolia.basescan.org/tx/',
  },
} as const;

export interface OnchainConfig {
  network: OnchainNetwork;
  networkName: string;
  chainId: number;
  token: 'USDC';
  tokenAddress: string;
  decimals: 6;
  recipient: string;
  explorerTxUrl: string;
  /** Server-only. Primary first, then the optional fallback. */
  rpcUrls: string[];
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function isUsableRpcUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ||
      (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname));
  } catch {
    return false;
  }
}

export function onchainConfig(env: NodeJS.ProcessEnv = process.env): OnchainConfig {
  const network = env.ONCHAIN_NETWORK?.trim() || 'base';
  const recipient = env.ONCHAIN_DONATION_ADDRESS?.trim() || '';
  const rpcUrls = [env.ONCHAIN_RPC_URL, env.ONCHAIN_RPC_URL_FALLBACK]
    .map((url) => url?.trim() || '')
    .filter(Boolean);

  if (network !== 'base' && network !== 'base-sepolia') throw new OnchainError('ONCHAIN_UNAVAILABLE');
  const chain = NETWORKS[network];
  // Pasting the token contract into the address field is an easy mistake. USDC
  // refuses transfers to its own contract, so every donation would fail.
  if (!ADDRESS.test(recipient) || /^0x0{40}$/.test(recipient) ||
      recipient.toLowerCase() === chain.tokenAddress.toLowerCase()) {
    throw new OnchainError('ONCHAIN_UNAVAILABLE');
  }
  if (rpcUrls.length === 0 || !rpcUrls.every(isUsableRpcUrl)) throw new OnchainError('ONCHAIN_UNAVAILABLE');

  return { network, ...chain, token: 'USDC', decimals: 6, recipient, rpcUrls };
}

/** The fields a browser may see. An allowlist, so a new private field cannot leak by default. */
export function publicOnchainConfig(config: OnchainConfig) {
  const { network, networkName, chainId, token, tokenAddress, decimals, recipient, explorerTxUrl } = config;
  return { network, networkName, chainId, token, tokenAddress, decimals, recipient, explorerTxUrl };
}

/**
 * Hidden by default in mainland China and in the countries under comprehensive
 * US sanctions; see docs/web3-payments-plan.md §6. Country codes cannot express
 * sub-national programs such as Crimea.
 */
const DEFAULT_BLOCKED = ['CN', 'CU', 'IR', 'KP'];

/**
 * Whether to offer crypto to this visitor, judged by Cloudflare's country
 * header and never by interface language.
 *
 * Fails closed in production: a missing header means the request did not come
 * through Cloudflare, and `XX` / `T1` mean Cloudflare could not place it. Local
 * development has no Cloudflare in front, so a missing header passes there.
 */
export function onchainAllowedFor(headers: Headers, env: NodeJS.ProcessEnv = process.env): boolean {
  const country = headers.get('cf-ipcountry')?.trim().toUpperCase();
  if (!country) return env.NODE_ENV !== 'production';
  if (!/^[A-Z]{2}$/.test(country) || country === 'XX') return false;

  const raw = env.ONCHAIN_BLOCKED_COUNTRIES?.trim();
  // Blank means the default list, not an empty one: `.env.example` ships it
  // blank, and that must not switch the restriction off. `none` does.
  if (raw?.toLowerCase() === 'none') return true;
  const blocked = raw ? raw.split(',').map((code) => code.trim().toUpperCase()).filter(Boolean) : DEFAULT_BLOCKED;
  // `CN;IR` or `China` would match no one and quietly lift the restriction.
  if (blocked.length === 0 || !blocked.every((code) => /^[A-Z]{2}$/.test(code))) return false;
  return !blocked.includes(country);
}

export function onchainFailure(error: unknown) {
  const known = error instanceof OnchainError;
  return { body: { error: known ? error.code : 'ONCHAIN_REQUEST_FAILED' }, status: known ? error.status : 502 };
}
