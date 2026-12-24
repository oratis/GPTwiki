/**
 * Confirm the live site is advertising the wallet we think it is.
 *
 * A swapped address is the worst failure this feature has: every donation goes
 * to someone else, irreversibly, and every page still looks right. The expected
 * values come from repository settings and the actual ones from the public
 * endpoint, so changing them unnoticed means breaching two systems.
 *
 * ONCHAIN_SITE_LIVE=true says the site is supposed to be offering USDC. Without
 * it, "switched off" passes. With it, that answer fails: whoever swaps the
 * address could also hide the option from this checker's country.
 *
 * Cloudflare turns GitHub's runners away with a 403. The check then asks the
 * second URL, Cloud Run itself, where the address is set. That still catches a
 * changed setting, but not a swap made at Cloudflare.
 *
 * Usage: ONCHAIN_DONATION_ADDRESS=0x… npx tsx scripts/check-onchain-address.ts https://gptwiki.net [https://origin.example]
 */
function ask(site: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(new URL('/api/onchain/config', site), {
    headers: { 'User-Agent': 'gptwiki-address-check', ...headers },
    cache: 'no-store',
    signal: AbortSignal.timeout(20_000),
  });
}

async function main(): Promise<void> {
  const [site, origin] = process.argv.slice(2);
  const expected = process.env.ONCHAIN_DONATION_ADDRESS?.trim().toLowerCase();
  const expectedNetwork = process.env.ONCHAIN_NETWORK?.trim() || 'base';
  const live = process.env.ONCHAIN_SITE_LIVE?.trim() === 'true';
  if (!site || !expected) throw new Error('Needs a site URL and ONCHAIN_DONATION_ADDRESS');

  let response = await ask(site);
  if (response.status === 403 && origin) {
    console.log('▸ Cloudflare refused this check, so it asks Cloud Run directly');
    // Cloudflare normally adds the country, and without one the option is hidden.
    response = await ask(origin, { 'CF-IPCountry': 'US' });
  }
  const body = await response.json().catch(() => null);
  // Only this exact answer means "off". Anything else that is not a 200, such as
  // an outage page or a Cloudflare challenge, leaves the question unanswered, and
  // an unanswered check must not report success.
  if (response.status === 503 && body?.error === 'ONCHAIN_UNAVAILABLE') {
    if (live) {
      throw new Error('The site should be offering USDC but says it is unavailable. Check the ONCHAIN_* settings on Cloud Run, including the blocked countries. If it was switched off on purpose, delete the variable ONCHAIN_SITE_LIVE.');
    }
    console.log('▸ on-chain donations are switched off on the site; nothing to compare');
    return;
  }
  if (!response.ok) throw new Error(`Could not verify the address: the site returned ${response.status}`);

  if (typeof body?.recipient !== 'string') throw new Error('Could not verify the address: the site sent something other than its settings');
  if (body.recipient.toLowerCase() !== expected) {
    throw new Error('THE SITE IS SHOWING A DIFFERENT DONATION ADDRESS. Clear ONCHAIN_DONATION_ADDRESS on Cloud Run now, then investigate.');
  }
  if (body.network !== expectedNetwork) {
    throw new Error(`The site is taking donations on ${body.network}, expected ${expectedNetwork}. Clear ONCHAIN_DONATION_ADDRESS on Cloud Run until this is fixed.`);
  }
  console.log('✓ the site shows the expected donation address');
  if (!live) console.warn('::warning::USDC is on, but the variable ONCHAIN_SITE_LIVE is not "true", so this check would not notice it disappearing.');
}

main().catch((error) => {
  console.error(`::error::${error instanceof Error ? error.message : 'Address check failed'}`);
  process.exitCode = 1;
});
