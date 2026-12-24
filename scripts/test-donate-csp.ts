/**
 * Tests for the /donate Content-Security-Policy (src/lib/donate-csp.ts, src/proxy.ts).
 *
 * No network, no build and no browser. A policy can fail in two quiet ways: too
 * loose, and it stops protecting the wallet address while still looking strict;
 * too tight, and it blocks the page's own scripts. Both are pinned here.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { donateCsp, donateLocale, googleAnalyticsInline, inlineScriptHashes, withDonateCsp } from '../src/lib/donate-csp';
import { locales } from '../src/lib/i18n/locales';

const root = path.join(__dirname, '..');
const source = (file: string) => readFileSync(path.join(root, file), 'utf8');
const sha256 = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;
const request = (pathname: string) => new NextRequest(`https://gptwiki.net${pathname}`);

function parse(csp: string | null): Record<string, string[]> {
  assert.ok(csp, 'no policy was set');
  const names = csp.split('; ').map((directive) => directive.split(' ')[0]);
  // A browser ignores the second copy of a directive.
  assert.equal(new Set(names).size, names.length, 'a directive is repeated');
  return Object.fromEntries(csp.split('; ').map((directive) => {
    const [name, ...sources] = directive.split(' ');
    return [name, sources];
  }));
}
const nonceOf = (csp: string | null) => parse(csp)['script-src'].find((s) => s.startsWith("'nonce-"));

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

async function main(): Promise<void> {
  console.log('\ndonate page CSP');

  // `server-only` is supplied by the Next bundler and is not an installed package.
  const loader = Module as unknown as { _load: (id: string, ...rest: unknown[]) => unknown };
  const load = loader._load;
  loader._load = (id, ...rest) => (id === 'server-only' ? {} : load(id, ...rest));
  const { proxy } = await import('../src/proxy');

  const html = `<script src="/a.js" async=""></script><script type="application/ld+json">{"a":1}</script>` +
    `<script id="_R_">boot()</script><script>self.push("é\n")</script><script>boot()</script>`;
  const built = mkdtempSync(path.join(tmpdir(), 'donate-csp-'));
  mkdirSync(path.join(built, '.next/server/app/ar'), { recursive: true });
  writeFileSync(path.join(built, '.next/server/app/ar/donate.html'), html);
  const cwd = process.cwd();
  process.chdir(built);

  await test('every locale of the page is covered, and nothing else is', () => {
    for (const locale of Object.keys(locales)) assert.equal(donateLocale(`/${locale}/donate`), locale);
    for (const other of ['/donate', '/en', '/en/arena', '/en/donate/x', '/en/donated', '/xx/donate', '/constructor/donate', '/embed/donate']) {
      assert.equal(donateLocale(other), null, other);
    }
  });

  await test('script-src never allows arbitrary inline script, eval or whole schemes', () => {
    for (const gaId of [undefined, 'G-TEST']) {
      const script = parse(donateCsp({ nonce: 'abc', gaId }))['script-src'];
      for (const bad of ["'unsafe-inline'", "'unsafe-eval'", "'unsafe-hashes'", '*', 'https:', 'http:', 'data:', 'blob:']) {
        assert.ok(!script.includes(bad), bad);
      }
    }
    assert.ok(parse(donateCsp({ nonce: 'abc', dev: true }))['script-src'].includes("'unsafe-eval'"), 'React needs it in dev');
  });

  await test('framing, plugins, <base> and form targets are locked down', () => {
    const policy = parse(donateCsp({ nonce: 'abc' }));
    assert.deepEqual(
      ['default-src', 'object-src', 'base-uri', 'form-action', 'frame-ancestors'].map((name) => policy[name].join(' ')),
      ["'self'", "'none'", "'none'", "'self'", "'none'"],
    );
  });

  await test('both PayPal SDK URLs the page can load are allowed', () => {
    const script = parse(donateCsp({ nonce: 'abc' }))['script-src'];
    const urls = source('src/lib/paypal/browser.ts').match(/https:\/\/[^']+\/web-sdk\/[^']+/g) ?? [];
    assert.equal(urls.length, 2);
    for (const url of urls) {
      assert.ok(script.some((s) => s.startsWith('https://*.') && new URL(url).hostname.endsWith(s.slice('https://*'.length))), url);
    }
  });

  await test('the analytics hash matches the script GoogleAnalytics.tsx really adds', () => {
    const inline = /<Script id="google-analytics"[^>]*>\s*\{`([\s\S]*?)`\}/.exec(source('src/components/layout/GoogleAnalytics.tsx'))?.[1];
    assert.equal(googleAnalyticsInline('G-TEST'), inline?.replace('${GA_ID}', 'G-TEST'));
    assert.ok(donateCsp({ nonce: 'abc', gaId: 'G-TEST' }).includes(sha256(googleAnalyticsInline('G-TEST'))));
  });

  await test('without an analytics id, no Google host is allowed', () => {
    assert.ok(!/google/.test(donateCsp({ nonce: 'abc' })));
  });

  await test('executable inline scripts are hashed once each; files and JSON-LD are not', () => {
    assert.deepEqual(inlineScriptHashes(html), [sha256('boot()'), sha256('self.push("é\n")')]);
  });

  await test('the proxy sends the prerendered page its own hashes', () => {
    const response = proxy(request('/ar/donate?from=header'));
    const script = parse(response?.headers.get('content-security-policy') ?? null)['script-src'];
    for (const hash of inlineScriptHashes(html)) assert.ok(script.includes(hash), hash);
  });

  await test('a page rendered per request gets a fresh nonce, and Next is told what it is', () => {
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (message: string) => { warnings.push(message); };
    try {
      const [a, b] = [1, 2].map(() => withDonateCsp(request('/en/donate'), 'en'));
      const csp = a.headers.get('content-security-policy');
      assert.match(nonceOf(csp) ?? '', /^'nonce-[A-Za-z0-9+/]{22}=='$/);
      assert.notEqual(nonceOf(csp), nonceOf(b.headers.get('content-security-policy')));
      assert.equal(a.headers.get('x-middleware-request-content-security-policy'), csp);
      assert.equal(warnings.length, 2, 'a missing prerendered page leaves a trace');
      mkdirSync(path.join(built, '.next/server/app/en'), { recursive: true });
      writeFileSync(path.join(built, '.next/server/app/en/donate.html'), html);
      const script = parse(withDonateCsp(request('/en/donate'), 'en').headers.get('content-security-policy'))['script-src'];
      assert.ok(script.includes(sha256('boot()')), 'a failed read is not remembered');
    } finally {
      console.warn = warn;
    }
  });

  await test('other pages get no policy, and /donate still redirects to a locale', () => {
    for (const other of ['/en', '/en/arena', '/zh/wiki/abc', '/embed/abc', '/api/paypal/config']) {
      assert.equal(proxy(request(other)), undefined, other);
    }
    assert.equal(proxy(request('/donate'))?.headers.get('location'), 'https://gptwiki.net/en/donate');
  });

  await test('every link to the page loads a new document, or the policy never applies', () => {
    const files = readdirSync(path.join(root, 'src'), { recursive: true, encoding: 'utf8' }).filter((file) => file.endsWith('.tsx'));
    assert.ok(files.length > 20);
    for (const file of files) {
      const code = source(path.join('src', file));
      assert.ok(!/(?:href=\{?|(?:push|replace)\()\s*["'`][^"'`]*\/donate\b/.test(code), `${file}: use DonateLink`);
    }
    assert.match(source('src/components/layout/DonateLink.tsx'), /<a /);
  });

  process.chdir(cwd);
  rmSync(built, { recursive: true });
  console.log(`\n${run - failures}/${run} passed`);
  if (failures) process.exit(1);
}
main().catch((error) => { console.error(error); process.exit(1); });
