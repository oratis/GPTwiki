/**
 * Confirm the live site is advertising the wallet we think it is.
 *
 * A swapped address is the worst failure this feature has: every donation goes
 * to someone else, irreversibly, and every page still looks right. The expected
 * value comes from repository settings and the actual one from the public
 * endpoint, so changing it unnoticed means breaching two systems.
 *
 * Usage: ONCHAIN_DONATION_ADDRESS=0x… npx tsx scripts/check-onchain-address.ts https://gptwiki.net
 */
async function main(): Promise<void> {
  const site = process.argv[2];
  const expected = process.env.ONCHAIN_DONATION_ADDRESS?.trim().toLowerCase();
  if (!site || !expected) throw new Error('Needs a site URL and ONCHAIN_DONATION_ADDRESS');

  const response = await fetch(new URL('/api/onchain/config', site), {
    headers: { 'User-Agent': 'gptwiki-address-check' },
    cache: 'no-store',
    signal: AbortSignal.timeout(20_000),
  });
  // 503 is the documented "off" state and shows no address at all. Anything else
  // that is not a 200, including a Cloudflare challenge, leaves the question
  // unanswered, and an unanswered check must not report success.
  if (response.status === 503) {
    console.log('▸ on-chain donations are switched off on the site; nothing to compare');
    return;
  }
  if (!response.ok) throw new Error(`Could not verify the address: the site returned ${response.status}`);

  const { recipient } = await response.json();
  if (typeof recipient !== 'string' || recipient.toLowerCase() !== expected) {
    throw new Error('THE SITE IS SHOWING A DIFFERENT DONATION ADDRESS. Clear ONCHAIN_DONATION_ADDRESS on Cloud Run now, then investigate.');
  }
  console.log('✓ the site shows the expected donation address');
}

main().catch((error) => {
  console.error(`::error::${error instanceof Error ? error.message : 'Address check failed'}`);
  process.exitCode = 1;
});
