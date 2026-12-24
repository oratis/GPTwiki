/**
 * Tests for the browser half of USDC donations (src/lib/onchain/browser.ts) and
 * its translations. No network: `fetch` is replaced per case.
 */
import assert from 'node:assert/strict';
import { onchainConfig, publicOnchainConfig } from '../src/lib/onchain/config';
import { confirmDonation, confirmOutcome, fetchOnchainConfig, paymentUri, txHashFrom, usdcAtomic } from '../src/lib/onchain/browser';
import { fillParams } from '../src/lib/i18n/fill';
import translations from '../src/lib/i18n/translations';

const HASH = `0x${'ab'.repeat(32)}`;
const CONFIG = publicOnchainConfig(onchainConfig({
  ONCHAIN_DONATION_ADDRESS: `0x${'1'.repeat(40)}`, ONCHAIN_RPC_URL: 'https://rpc.example',
} as unknown as NodeJS.ProcessEnv));

let failures = 0;
let run = 0;
async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  run++;
  const fetch = globalThis.fetch;
  try {
    await fn();
    console.log(`  ok  ${name}`);
  } catch (err) {
    failures++;
    console.error(`FAIL  ${name}`);
    console.error(`      ${(err as Error).message.split('\n').join('\n      ')}`);
  } finally {
    globalThis.fetch = fetch;
  }
}
/** Answer each request with the next reply; the last one repeats. */
function replies(...queue: (Response | Error)[]) {
  let calls = 0;
  globalThis.fetch = async () => {
    const reply = queue[Math.min(calls++, queue.length - 1)];
    if (reply instanceof Error) throw reply;
    return reply.clone();
  };
  return () => calls;
}

async function main(): Promise<void> {
  console.log('\ndonate page: USDC');
  const live = new AbortController().signal;

  await test('every cent from $1 to $10,000 converts exactly', () => {
    for (let cents = 100; cents <= 1_000_000; cents++) {
      const text = `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
      if (usdcAtomic(text) !== `${cents}0000`) assert.fail(`${text} became ${usdcAtomic(text)}`);
    }
    assert.equal(usdcAtomic('10'), '10000000');
    assert.equal(usdcAtomic('5.5'), '5500000');
    for (const bad of ['', '0', '0.99', '10000.01', '1.234', '1e3', '-5', 'abc']) assert.equal(usdcAtomic(bad), null, bad);
  });

  await test('the payment request names our token, chain, recipient and amount', () => {
    assert.equal(paymentUri(CONFIG, '10000000'),
      `ethereum:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913@8453/transfer?address=0x${'1'.repeat(40)}&uint256=10000000`);
  });

  await test('a hash is found in what donors paste, and near misses are refused', () => {
    assert.equal(txHashFrom(`  ${HASH}\n`), HASH);
    assert.equal(txHashFrom(`https://basescan.org/tx/${HASH.toUpperCase().replace('0X', '0x')}?a=1`), HASH);
    for (const bad of ['', '0x12', HASH.slice(2), `${HASH}ab`, `0x${'1'.repeat(40)}`]) assert.equal(txHashFrom(bad), null, bad);
  });

  await test('USDC is offered only on a complete reply', async () => {
    replies(Response.json(CONFIG));
    assert.deepEqual(await fetchOnchainConfig(live), CONFIG);
    for (const reply of [
      Response.json({ error: 'ONCHAIN_UNAVAILABLE' }, { status: 503 }), Response.json({}),
      Response.json({ ...CONFIG, recipient: '0x123' }), new Response('<html>'), new Error('offline'),
    ]) {
      replies(reply);
      assert.equal(await fetchOnchainConfig(live), null);
    }
  });

  await test('each answer gets its own message, and only a real receipt says thank you', () => {
    const key = (status: number, error?: string) => {
      const outcome = confirmOutcome(status, error ? { error } : null);
      return outcome.kind === 'error' ? outcome.messageKey : outcome.kind;
    };
    assert.deepEqual(confirmOutcome(200, { status: 'included', amount: '10.00', txHash: HASH }), { kind: 'received', amount: '10.00', txHash: HASH });
    assert.equal(key(200), 'donate.usdc.checkUnavailable', '200 without a body is not a receipt');
    assert.equal(key(202), 'pending');
    assert.equal(key(400, 'INVALID_TX_HASH'), 'donate.usdc.invalidHash');
    assert.equal(key(422, 'TRANSFER_NOT_FOUND'), 'donate.usdc.notFound');
    assert.equal(key(422, 'TRANSACTION_FAILED'), 'donate.usdc.failed');
    for (const status of [0, 429, 502, 503]) assert.equal(key(status), 'donate.usdc.checkUnavailable');
  });

  await test('a pending transaction is retried a bounded number of times', async () => {
    const pending = Response.json({ status: 'pending' }, { status: 202 });
    let calls = replies(pending, pending, Response.json({ status: 'included', amount: '5.00', txHash: HASH }));
    assert.equal((await confirmDonation(HASH, live, [0, 0, 0])).kind, 'received');
    assert.equal(calls(), 3);
    calls = replies(pending);
    assert.equal((await confirmDonation(HASH, live, [0, 0])).kind, 'pending');
    assert.equal(calls(), 3);
    calls = replies(Response.json({ error: 'TRANSFER_NOT_FOUND' }, { status: 422 }));
    assert.equal((await confirmDonation(HASH, live, [0, 0])).kind, 'error');
    assert.equal(calls(), 1, 'a final answer is not retried');
  });

  await test('leaving the page stops the retries', async () => {
    const controller = new AbortController();
    const calls = replies(Response.json({ status: 'pending' }, { status: 202 }));
    const checking = confirmDonation(HASH, controller.signal, [5, 5, 5, 5]);
    controller.abort();
    await checking;
    assert.ok(calls() <= 1);
  });

  await test('every locale has every donate string, with the same placeholders', () => {
    const slots = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort().join();
    const keys = Object.keys(translations.en).filter((key) => key.startsWith('donate.'));
    assert.ok(keys.length > 40);
    for (const [locale, strings] of Object.entries(translations)) {
      for (const key of keys) {
        assert.ok(strings[key], `${locale} is missing ${key}`);
        assert.equal(slots(strings[key]), slots(translations.en[key]), `${locale} ${key}`);
      }
    }
  });

  await test('a value used twice in one sentence is filled in both times', () => {
    for (const [locale, strings] of Object.entries(translations)) {
      const text = fillParams(strings['donate.usdc.pending'], { network: 'Base' });
      assert.ok(text.split('Base').length === 3 && !text.includes('{'), `${locale}: ${text}`);
    }
    assert.equal(fillParams('{a} {b}', { a: '$&', b: 0 }), '$& 0');
    assert.equal(fillParams('no values'), 'no values');
  });

  console.log(`\n${run - failures}/${run} passed`);
  if (failures) process.exit(1);
}
main().catch((error) => { console.error(error); process.exit(1); });
