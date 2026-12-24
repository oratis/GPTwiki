/**
 * Tests for direct USDC donations (src/lib/onchain, src/app/api/onchain).
 *
 * No network and no Firestore: RPC, storage and the sanctions list are injected.
 * The failures pinned here are the quiet ones. A wrong answer in this code does
 * not crash; it thanks someone for a payment that never came, or says nothing
 * about one that did.
 */
import assert from 'node:assert/strict';
import type { Firestore } from 'firebase-admin/firestore';
import { NextRequest } from 'next/server';
import { GET as getConfig } from '../src/app/api/onchain/config/route';
import { POST as confirm } from '../src/app/api/onchain/confirm/route';
import { OnchainError, onchainAllowedFor, onchainConfig, publicOnchainConfig } from '../src/lib/onchain/config';
import { recordDonation } from '../src/lib/onchain/ledger';
import { reconcile, type Cursor, type ReconcileOptions, type ReconcileStore } from '../src/lib/onchain/reconcile';
import { createRpc, padAddress, toHex, type RpcCall } from '../src/lib/onchain/rpc';
import { createSanctionsCheck, parseSanctionedAddresses } from '../src/lib/onchain/sanctions';
import { TRANSFER_TOPIC, donationsInReceipt, formatUsdc, type Donation, type Receipt, type TransferLog } from '../src/lib/onchain/transfers';

const ME = '0x1111111111111111111111111111111111111111';
const DONOR = '0x2222222222222222222222222222222222222222';
const OTHER = '0x3333333333333333333333333333333333333333';
const HASH = `0x${'ab'.repeat(32)}`;
const ENV = {
  NODE_ENV: 'production',
  ONCHAIN_DONATION_ADDRESS: ME,
  ONCHAIN_RPC_URL: 'https://rpc.example/v2/secret-key',
} as NodeJS.ProcessEnv;
const CONFIG = onchainConfig(ENV);

const log = (over: Partial<TransferLog> & { from?: string; to?: string; amount?: bigint } = {}): TransferLog => ({
  address: CONFIG.tokenAddress.toLowerCase(),
  topics: [TRANSFER_TOPIC, `0x${padAddress(over.from ?? DONOR)}`, `0x${padAddress(over.to ?? ME)}`],
  data: `0x${(over.amount ?? BigInt(10_000_000)).toString(16).padStart(64, '0')}`,
  logIndex: over.logIndex ?? '0x0',
  blockNumber: over.blockNumber ?? '0x64',
  transactionHash: over.transactionHash ?? HASH,
  ...(over.address ? { address: over.address } : {}),
  ...(over.removed ? { removed: true } : {}),
});
const receipt = (logs: TransferLog[], status = '0x1'): Receipt =>
  ({ status, transactionHash: HASH, blockNumber: logs[0]?.blockNumber ?? '0x64', logs });

let failures = 0;
let run = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  run++;
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (err) {
    failures++;
    console.error(`FAIL  ${name}`);
    console.error(`      ${(err as Error).message.split('\n').join('\n      ')}`);
  }
}

/** Swap env and fetch for one call into a route handler, and silence its logs. */
async function withRuntime<T>(env: Partial<NodeJS.ProcessEnv>, rpcResult: unknown, fn: () => Promise<T>): Promise<T> {
  const previous = { env: process.env, fetch: globalThis.fetch, error: console.error };
  process.env = { ...env } as NodeJS.ProcessEnv;
  console.error = () => {};
  globalThis.fetch = async () => {
    if (rpcResult instanceof Error) throw rpcResult;
    return Response.json({ jsonrpc: '2.0', id: 1, result: rpcResult });
  };
  try {
    return await fn();
  } finally {
    process.env = previous.env;
    globalThis.fetch = previous.fetch;
    console.error = previous.error;
  }
}

/** A chain small enough to read: logs, a finalized height, and optional faults. */
function fakeChain(logs: TransferLog[], options: {
  finalized: number; chainId?: number; maxRange?: number; dropLogs?: boolean; openingBalance?: bigint;
}) {
  const calls: { method: string; params: unknown[] }[] = [];
  const opening = options.openingBalance ?? BigInt(0);
  const party = (l: TransferLog, index: number) => `0x${l.topics[index].slice(26)}`;
  const rpc = (async (method: string, params: unknown[]) => {
    calls.push({ method, params });
    if (method === 'eth_chainId') return toHex(options.chainId ?? 8453);
    if (method === 'eth_getBlockByNumber') {
      return params[0] === 'finalized' ? { number: toHex(options.finalized) } : { timestamp: toHex(1_700_000_000 + Number(params[0])) };
    }
    if (method === 'eth_call') {
      const block = Number(params[1]);
      return toHex(logs.filter((l) => Number(l.blockNumber) <= block).reduce((sum, l) =>
        sum + (party(l, 2) === ME ? BigInt(l.data) : BigInt(0)) - (party(l, 1) === ME ? BigInt(l.data) : BigInt(0)), opening));
    }
    if (method === 'eth_getLogs') {
      const filter = params[0] as { fromBlock: string; toBlock: string; topics: (string | null)[] };
      const [from, to] = [Number(filter.fromBlock), Number(filter.toBlock)];
      if (options.maxRange && to - from + 1 > options.maxRange) throw new Error('range too wide');
      if (options.dropLogs) return [];
      return logs.filter((l) => Number(l.blockNumber) >= from && Number(l.blockNumber) <= to &&
        filter.topics.every((topic, i) => topic === null || l.topics[i] === topic));
    }
    if (method === 'eth_getTransactionReceipt') {
      const mine = logs.filter((l) => l.transactionHash === params[0]);
      return mine.length ? receipt(mine) : null;
    }
    throw new Error(`unexpected ${method}`);
  }) as RpcCall;
  return { rpc, calls };
}

function fakeStore(cursor: Cursor | null = null, included: { id: string; txHash: string; blockNumber: number }[] = []) {
  const rows = new Map<string, { status: string; sanctioned: boolean; donation?: Donation }>(
    included.map((row) => [row.id, { status: 'included', sanctioned: false }]));
  const state = { cursor, rows };
  const store: ReconcileStore = {
    readCursor: async () => state.cursor,
    writeCursor: async (next) => { state.cursor = next; },
    recordFinalized: async (donation, _time, sanctioned) => {
      if (rows.has(donation.id)) return false;
      rows.set(donation.id, { status: 'finalized', sanctioned, donation });
      return true;
    },
    listIncluded: async () => included.filter((row) => rows.get(row.id)?.status === 'included'),
    markFinalized: async (id, _time, sanctioned) => { rows.set(id, { status: 'finalized', sanctioned }); },
  };
  return { store, state };
}
const OPTIONS: ReconcileOptions = { lookbackBlocks: 100, pageSize: 50, segmentSize: 100, retryDelayMs: 0, isSanctioned: async () => false };

async function main(): Promise<void> {
  console.log('\nonchain donations');

  await test('unset, malformed or self-defeating settings switch the feature off', () => {
    for (const bad of [
      { ONCHAIN_DONATION_ADDRESS: '' }, { ONCHAIN_DONATION_ADDRESS: '0x123' },
      { ONCHAIN_DONATION_ADDRESS: `0x${'0'.repeat(40)}` },
      { ONCHAIN_DONATION_ADDRESS: CONFIG.tokenAddress.toLowerCase() },
      { ONCHAIN_RPC_URL: '' }, { ONCHAIN_RPC_URL: 'http://rpc.example' }, { ONCHAIN_RPC_URL: 'nonsense' },
      { ONCHAIN_NETWORK: 'ethereum' },
    ]) {
      assert.throws(() => onchainConfig({ ...ENV, ...bad }), OnchainError, JSON.stringify(bad));
    }
    assert.equal(onchainConfig({ ...ENV, ONCHAIN_NETWORK: '' }).chainId, 8453);
    assert.equal(onchainConfig({ ...ENV, ONCHAIN_NETWORK: 'base-sepolia' }).chainId, 84532);
  });

  await test('the RPC URL, which holds a key, never reaches the browser', () => {
    assert.ok(!JSON.stringify(publicOnchainConfig(CONFIG)).includes('secret-key'));
  });

  await test('region check follows the Cloudflare country and fails closed', () => {
    const allowed = (country: string | null, env: Partial<NodeJS.ProcessEnv> = {}) =>
      onchainAllowedFor(new Headers(country === null ? {} : { 'cf-ipcountry': country }), { ...ENV, ...env } as NodeJS.ProcessEnv);
    assert.equal(allowed('US'), true);
    for (const blocked of ['CN', 'cn', 'CU', 'IR', 'KP', 'XX', 'T1', null]) assert.equal(allowed(blocked), false, String(blocked));
    assert.equal(allowed('CN', { ONCHAIN_BLOCKED_COUNTRIES: '' }), false, 'blank keeps the default list');
    assert.equal(allowed('FR', { ONCHAIN_BLOCKED_COUNTRIES: 'fr, de' }), false);
    assert.equal(allowed('CN', { ONCHAIN_BLOCKED_COUNTRIES: 'none' }), true);
    assert.equal(allowed('US', { ONCHAIN_BLOCKED_COUNTRIES: 'CN,' }), true, 'trailing comma');
    for (const typo of ['CN;IR', 'CN CU IR KP', 'China,Iran', ',']) assert.equal(allowed('CN', { ONCHAIN_BLOCKED_COUNTRIES: typo }), false, typo);
    assert.equal(allowed(null, { NODE_ENV: 'development' }), true);
  });

  await test('only real USDC, to us, in a successful transaction counts', () => {
    const read = (r: Receipt) => donationsInReceipt(r, CONFIG).length;
    assert.equal(read(receipt([log()])), 1);
    assert.equal(read(receipt([log()], '0x0')), 0, 'reverted');
    assert.equal(read(receipt([log({ address: OTHER })])), 0, 'counterfeit token');
    assert.equal(read(receipt([log({ to: OTHER })])), 0, 'someone else');
    assert.equal(read(receipt([log({ amount: BigInt(0) })])), 0, 'zero-value poisoning');
    assert.equal(read(receipt([log({ removed: true })])), 0, 'reorged out');
    assert.equal(read(receipt([log({ from: ME })])), 0, 'wallet to itself');
  });

  await test('two transfers in one transaction are two ledger rows', () => {
    const found = donationsInReceipt(receipt([log(), log({ logIndex: '0x7' })]), CONFIG);
    assert.deepEqual(found.map((d) => d.id), [`eip155-8453_${HASH}_0`, `eip155-8453_${HASH}_7`]);
  });

  await test('amounts stay exact far beyond what a float can hold', () => {
    assert.equal(formatUsdc('10000000'), '10.00');
    assert.equal(formatUsdc('1'), '0.000001');
    assert.equal(formatUsdc('5500000'), '5.50');
    assert.equal(formatUsdc('1234567'), '1.234567');
    assert.equal(formatUsdc('90071992547409931234567'), '90071992547409931.234567');
  });

  await test('recording the same donation twice keeps the first row', async () => {
    const docs = new Map<string, Record<string, unknown>>();
    const db = { collection: () => ({ doc: (id: string) => ({
      create: async (data: Record<string, unknown>) => {
        if (docs.has(id)) throw Object.assign(new Error('exists'), { code: 6 });
        docs.set(id, data);
      },
      get: async () => ({ get: (field: string) => docs.get(id)?.[field] }),
    }) }) } as unknown as Firestore;
    const [donation] = donationsInReceipt(receipt([log()]), CONFIG);
    assert.deepEqual(await recordDonation(db, donation, 'finalized'), { created: true, status: 'finalized' });
    assert.deepEqual(await recordDonation(db, donation, 'included'), { created: false, status: 'finalized' });
    assert.equal(docs.size, 1);
    assert.equal(docs.get(donation.id)?.amount, '10.00');
    assert.equal(docs.get(donation.id)?.provider, 'usdc-base');
    assert.equal(docs.get(donation.id)?.chainId, 8453);
  });

  await test('RPC falls back to the second URL and never logs the first one', async () => {
    const previous = { fetch: globalThis.fetch, error: console.error };
    const logged: string[] = [];
    console.error = (...parts: unknown[]) => { logged.push(JSON.stringify(parts)); };
    globalThis.fetch = async (url) => String(url).includes('secret-key')
      ? Response.json({ error: { code: -32011, message: 'request limit reached' } })
      : Response.json({ result: '0x2105' });
    try {
      assert.equal(await createRpc([ENV.ONCHAIN_RPC_URL!, 'https://backup.example'])('eth_chainId', []), '0x2105');
      await assert.rejects(createRpc([ENV.ONCHAIN_RPC_URL!])('eth_chainId', []), (e: OnchainError) => e.code === 'RPC_UNAVAILABLE' && e.status === 502);
    } finally {
      globalThis.fetch = previous.fetch;
      console.error = previous.error;
    }
    assert.ok(logged.length > 0 && !logged.join().includes('secret-key'));
  });

  await test('config route: off, blocked and on', async () => {
    const get = (env: Partial<NodeJS.ProcessEnv>, country = 'US') => withRuntime(env, null, () =>
      getConfig(new NextRequest('http://localhost/api/onchain/config', { headers: { 'cf-ipcountry': country } })));
    assert.equal((await get({ NODE_ENV: 'production' })).status, 503);
    const blocked = await get(ENV, 'CN');
    assert.equal(blocked.status, 503);
    assert.deepEqual(await blocked.json(), { error: 'ONCHAIN_UNAVAILABLE' });
    const on = await get(ENV);
    assert.equal(on.status, 200);
    assert.equal(on.headers.get('cache-control'), 'no-store');
    assert.equal((await on.json()).recipient, ME);
  });

  await test('confirm route: bad hash, unknown, failed, unrelated and RPC-down each get their own answer', async () => {
    let client = 0;
    const post = async (body: string, rpcResult: unknown, country = 'US') => {
      const response = await withRuntime(ENV, rpcResult, () => confirm(new NextRequest('http://localhost/api/onchain/confirm', {
        method: 'POST', body, headers: { 'cf-ipcountry': country, 'cf-connecting-ip': `10.0.0.${++client}` },
      })));
      const json = await response.json();
      return [response.status, json.error ?? json.status];
    };
    const good = JSON.stringify({ txHash: HASH });
    assert.deepEqual(await post('{', null), [400, 'INVALID_TX_HASH']);
    assert.deepEqual(await post('{"txHash":"0x12"}', null), [400, 'INVALID_TX_HASH']);
    assert.deepEqual(await post(good, null), [202, 'pending']);
    assert.deepEqual(await post(good, receipt([log()], '0x0')), [422, 'TRANSACTION_FAILED']);
    assert.deepEqual(await post(good, receipt([log({ to: OTHER })])), [422, 'TRANSFER_NOT_FOUND']);
    assert.deepEqual(await post(good, new Error('down')), [502, 'RPC_UNAVAILABLE']);
    assert.deepEqual(await post(good, null, 'CN'), [503, 'ONCHAIN_UNAVAILABLE']);
  });

  await test('confirm route: inventing a new client id for every request does not lift the limit', async () => {
    const statuses = await withRuntime(ENV, null, async () => {
      const seen: number[] = [];
      for (let i = 0; i < 200; i++) {
        seen.push((await confirm(new NextRequest('http://localhost/api/onchain/confirm', {
          method: 'POST', body: JSON.stringify({ txHash: HASH }), headers: { 'cf-ipcountry': 'US', 'cf-connecting-ip': `10.1.0.${i}` },
        }))).status);
      }
      return seen;
    });
    assert.ok(statuses[0] === 202 && statuses.at(-1) === 429);
  });

  await test('reconcile records an unreported donation once, however often it runs', async () => {
    const { rpc } = fakeChain([log({ blockNumber: toHex(150) })], { finalized: 300 });
    const { store, state } = fakeStore({ block: 100, balance: '0' });
    const first = await reconcile(CONFIG, rpc, store, OPTIONS);
    assert.deepEqual([first.recorded, first.scannedTo], [1, 300]);
    assert.deepEqual(state.cursor, { block: 300, balance: '10000000' });
    state.cursor = { block: 100, balance: '0' };
    assert.equal((await reconcile(CONFIG, rpc, store, OPTIONS)).recorded, 0);
    assert.equal(state.rows.size, 1);
  });

  await test('reconcile covers every block exactly once and never passes finalized', async () => {
    const { rpc, calls } = fakeChain([], { finalized: 333, maxRange: 20 });
    const { store } = fakeStore({ block: 100, balance: '0' });
    await reconcile(CONFIG, async <T>(m: string, p: unknown[]) => rpc<T>(m, p), store, OPTIONS);
    const ranges = calls.filter((c) => c.method === 'eth_getLogs')
      .map((c) => c.params[0] as { fromBlock: string; toBlock: string; topics: unknown[] })
      .filter((f) => f.topics.length === 3 && Number(f.toBlock) - Number(f.fromBlock) < 20)
      .map((f) => [Number(f.fromBlock), Number(f.toBlock)]);
    assert.equal(ranges[0][0], 101);
    assert.equal(ranges.at(-1)![1], 333);
    for (let i = 1; i < ranges.length; i++) assert.equal(ranges[i][0], ranges[i - 1][1] + 1);
  });

  await test('an RPC that silently drops logs stops the run and leaves the cursor alone', async () => {
    const { rpc } = fakeChain([log({ blockNumber: toHex(150) })], { finalized: 300, dropLogs: true });
    const { store, state } = fakeStore({ block: 100, balance: '0' });
    await assert.rejects(reconcile(CONFIG, rpc, store, OPTIONS), /Balance mismatch/);
    assert.deepEqual(state.cursor, { block: 100, balance: '0' });
  });

  await test('a failure part-way keeps the finished segment and nothing beyond it', async () => {
    const chain = fakeChain([log({ blockNumber: toHex(150) })], { finalized: 400 });
    const { store, state } = fakeStore({ block: 100, balance: '0' });
    const flaky = (async (method: string, params: unknown[]) => {
      if (method === 'eth_getLogs' && Number((params[0] as { fromBlock: string }).fromBlock) > 200) throw new Error('down');
      return chain.rpc(method, params);
    }) as RpcCall;
    await assert.rejects(reconcile(CONFIG, flaky, store, OPTIONS), /down/);
    assert.equal(state.cursor?.block, 200);
    assert.equal(state.rows.size, 1);
  });

  await test('a short rate limit is waited out, without asking for smaller ranges', async () => {
    const chain = fakeChain([log({ blockNumber: toHex(150) })], { finalized: 300 });
    const { store, state } = fakeStore({ block: 100, balance: '0' });
    const refusals = new Map<string, number>();
    const limited = (async (method: string, params: unknown[]) => {
      const key = method + JSON.stringify(params);
      refusals.set(key, (refusals.get(key) ?? 0) + 1);
      if (refusals.get(key)! <= 2) throw new Error('too many requests');
      return chain.rpc(method, params);
    }) as RpcCall;
    assert.equal((await reconcile(CONFIG, limited, store, OPTIONS)).recorded, 1);
    assert.equal(state.cursor?.block, 300);
    const widths = chain.calls.filter((c) => c.method === 'eth_getLogs').map((c) => c.params[0] as { fromBlock: string; toBlock: string })
      .map((f) => Number(f.toBlock) - Number(f.fromBlock) + 1);
    assert.deepEqual([...new Set(widths)], [50]);
  });

  await test('moving money out of the wallet is not mistaken for missing logs', async () => {
    const { rpc } = fakeChain([
      log({ blockNumber: toHex(150) }),
      log({ blockNumber: toHex(160), from: ME, to: OTHER, amount: BigInt(4_000_000), transactionHash: `0x${'cd'.repeat(32)}` }),
    ], { finalized: 300 });
    const { store, state } = fakeStore({ block: 100, balance: '0' });
    assert.equal((await reconcile(CONFIG, rpc, store, OPTIONS)).recorded, 1);
    assert.equal(state.cursor?.balance, '6000000');
  });

  await test('an RPC for the wrong chain is refused rather than reported as a quiet hour', async () => {
    const { rpc } = fakeChain([], { finalized: 300, chainId: 1 });
    await assert.rejects(reconcile(CONFIG, rpc, fakeStore().store, OPTIONS), /chain 1, expected 8453/);
  });

  await test('a first run looks back, and says so when money was already there', async () => {
    const { rpc } = fakeChain([], { finalized: 1000, openingBalance: BigInt(7_000_000) });
    const { store } = fakeStore();
    const report = await reconcile(CONFIG, rpc, store, OPTIONS);
    assert.deepEqual([report.scannedFrom, report.unexplainedStartingBalance], [900, '7000000']);
    assert.equal((await reconcile(CONFIG, rpc, fakeStore().store, { ...OPTIONS, fromBlock: 950 })).scannedFrom, 950);
  });

  await test('confirmed rows become final, wait if too recent, and are reported if they vanished', async () => {
    const row = (hash: string, block: number) => ({ id: `eip155-8453_${hash}_0`, txHash: hash, blockNumber: block });
    const [gone, recent] = [`0x${'01'.repeat(32)}`, `0x${'02'.repeat(32)}`];
    const { rpc } = fakeChain([log({ blockNumber: toHex(150) })], { finalized: 300 });
    const { store, state } = fakeStore({ block: 200, balance: '10000000' }, [row(HASH, 150), row(gone, 160), row(recent, 301)]);
    const report = await reconcile(CONFIG, rpc, store, OPTIONS);
    assert.deepEqual([report.finalized, report.missing], [1, [row(gone, 160).id]]);
    assert.equal(state.rows.get(row(HASH, 150).id)?.status, 'finalized');
    assert.equal(state.rows.get(row(gone, 160).id)?.status, 'included', 'never edited automatically');
  });

  await test('a sanctioned sender is recorded and flagged', async () => {
    const { rpc } = fakeChain([log({ blockNumber: toHex(150) })], { finalized: 300 });
    const { store, state } = fakeStore({ block: 100, balance: '0' });
    const report = await reconcile(CONFIG, rpc, store, { ...OPTIONS, isSanctioned: async (a) => a === DONOR });
    assert.deepEqual(report.sanctioned, [`eip155-8453_${HASH}_0`]);
    assert.equal(state.rows.get(report.sanctioned[0])?.sanctioned, true);
  });

  await test('a sanctions alert is raised even when the same run fails later', async () => {
    const donation = log({ blockNumber: toHex(150) });
    const chain = fakeChain([donation], { finalized: 300 });
    const { store, state } = fakeStore({ block: 100, balance: '0' }, [{ id: 'eip155-8453_0x01_0', txHash: '0x01', blockNumber: 120 }]);
    const flaky = (async (method: string, params: unknown[]) => {
      if (method === 'eth_getTransactionReceipt') throw new Error('down');
      return chain.rpc(method, params);
    }) as RpcCall;
    const alerts: string[] = [];
    await assert.rejects(reconcile(CONFIG, flaky, store, { ...OPTIONS, isSanctioned: async () => true, onSanctioned: (id) => alerts.push(id) }), /down/);
    assert.equal(state.cursor?.block, 300, 'the next run will not see this block again');
    assert.deepEqual(alerts, [`eip155-8453_${HASH}_0`]);
  });

  await test('many transfers in one block cost one block lookup', async () => {
    const { rpc, calls } = fakeChain([0, 1, 2, 3].map((i) => log({ blockNumber: toHex(150), logIndex: toHex(i) })), { finalized: 200 });
    const { store } = fakeStore({ block: 100, balance: '0' });
    assert.equal((await reconcile(CONFIG, rpc, store, OPTIONS)).recorded, 4);
    assert.equal(calls.filter((c) => c.method === 'eth_getBlockByNumber' && c.params[0] !== 'finalized').length, 1);
  });

  await test('OFAC parsing finds addresses in either file and across the cut between them', () => {
    const [a, b, c] = ['a', 'b', 'c'].map((ch) => `0x${ch.repeat(40)}`);
    const sdn = `1,"X",-0- ,"Digital Currency Address - ETH ${a.toUpperCase().replace('0X', '0x')};"\r\n2,"Y",-0- ,"Digital Currency Address - ETH ${b.slice(0, 20)}"\r\n`;
    const comments = `2,"${b.slice(20)}; alt. Digital Currency Address - ARB ${c};"\r\n`;
    assert.deepEqual([...parseSanctionedAddresses(sdn, comments)].sort(), [a, b, c]);
  });

  await test('the sanctions list is fetched once, and only when needed', async () => {
    let loads = 0;
    const check = createSanctionsCheck(async () => { loads++; return new Set([DONOR]); });
    assert.equal(loads, 0);
    assert.deepEqual([await check(DONOR.toUpperCase().replace('0X', '0x')), await check(OTHER)], [true, false]);
    assert.equal(loads, 1);
  });

  console.log(`\n${run - failures}/${run} passed`);
  if (failures) process.exit(1);
}
main().catch((error) => { console.error(error); process.exit(1); });
