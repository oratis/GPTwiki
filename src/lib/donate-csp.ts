/**
 * Content-Security-Policy for /donate, the page that shows a wallet address.
 *
 * Script that reaches this page could swap that address, and a crypto payment
 * cannot be reversed. So inline script runs only if this build or this request
 * vouches for it:
 *
 *   hashes  /donate is prerendered, so its inline scripts are fixed at build
 *           time. Hashing the built HTML keeps the page static.
 *   nonce   covers inline script written per request: every script under
 *           `next dev`, every script if the page is ever rendered dynamically,
 *           and the bot-detection script Cloudflare adds at the edge, which
 *           takes its nonce from this response header.
 *
 * Keep the page fully static or fully dynamic. Regenerating it at run time
 * (`revalidate`, `revalidatePath`) could change its scripts under the hashes and
 * block them. And never cache its HTML at the edge: that would reuse the nonce.
 *
 * What it does not do: injected HTML that merely shows another address needs no
 * script, and neither does one served by a compromised origin.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { NextResponse, type NextRequest } from 'next/server';
import { locales } from '@/lib/i18n/locales';

/** The locale of a donate page path, or null for any other path. */
export function donateLocale(pathname: string): string | null {
  const locale = /^\/([a-z]+)\/donate\/?$/.exec(pathname)?.[1];
  return locale && Object.hasOwn(locales, locale) ? locale : null;
}

const sha256 = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;

/** CSP sources for the inline scripts in a page. JSON-LD never executes, so it needs none. */
export function inlineScriptHashes(html: string): string[] {
  const hashes = new Set<string>();
  for (const [, attributes, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
    if (/\ssrc=/.test(attributes) || /\stype="application\/(ld\+)?json"/.test(attributes)) continue;
    hashes.add(sha256(body));
  }
  return [...hashes];
}

/**
 * The inline script of components/layout/GoogleAnalytics.tsx, byte for byte.
 * next/script adds it in the browser without a nonce, so it needs its hash here.
 */
export const googleAnalyticsInline = (id: string) => `
          window.dataLayer = window.dataLayer || [];
          function gtag(){dataLayer.push(arguments);}
          gtag('js', new Date());
          gtag('config', '${id}', {
            page_path: window.location.pathname,
          });
        `;

export interface PolicyInput {
  nonce: string;
  hashes?: string[];
  gaId?: string;
  dev?: boolean;
}

export function donateCsp({ nonce, hashes = [], gaId, dev = false }: PolicyInput): string {
  // developer.paypal.com/sdk/js/csp. The wildcards include the sandbox hosts.
  // Its venmo.com entries are left out: this page only offers PayPal itself.
  const paypal = ['https://*.paypal.com', 'https://*.paypalobjects.com'];
  // developers.google.com/tag-platform/security/guides/csp, Google Analytics 4
  const ga = gaId ? ['https://www.googletagmanager.com', 'https://*.google-analytics.com'] : [];

  const directives: Record<string, string[]> = {
    'default-src': ["'self'"],
    'script-src': [
      "'self'", `'nonce-${nonce}'`, ...hashes, ...paypal,
      ...(gaId ? [sha256(googleAnalyticsInline(gaId)), 'https://www.googletagmanager.com/gtag/js'] : []),
      // Cloudflare Web Analytics, added at the edge
      'https://static.cloudflareinsights.com',
      // React needs eval for its development error stacks, never in production
      ...(dev ? ["'unsafe-eval'"] : []),
    ],
    // PayPal asks for this or a nonce, and lib/paypal/browser.ts passes no nonce.
    // Current Chrome styles the overlay without it; browsers lacking
    // adoptedStyleSheets (Safari before 16.4) fall back to <style> elements.
    'style-src': ["'self'", "'unsafe-inline'"],
    // Any host, because the policy stays with the document when the visitor moves
    // on, and articles and chat answers show images from anywhere.
    'img-src': ["'self'", 'data:', 'https:'],
    'connect-src': ["'self'", ...paypal, ...ga, ...(gaId ? ['https://*.google.com'] : []), 'https://cloudflareinsights.com'],
    'frame-src': paypal,
    'object-src': ["'none'"],
    'base-uri': ["'none'"],
    'form-action': ["'self'"],
    'frame-ancestors': ["'none'"],
  };
  return Object.entries(directives).map(([name, sources]) => `${name} ${sources.join(' ')}`).join('; ');
}

const builtHashes = new Map<string, string[]>();

/** Hashes for the prerendered page, read once per locale. None if it was not prerendered. */
function prerenderedHashes(locale: string): string[] {
  const known = builtHashes.get(locale);
  if (known) return known;
  try {
    const file = path.join(/* turbopackIgnore: true */ process.cwd(), '.next/server/app', locale, 'donate.html');
    const hashes = inlineScriptHashes(readFileSync(file, 'utf8'));
    builtHashes.set(locale, hashes);
    return hashes;
  } catch {
    // Right if the page is now rendered per request. If it is still static, its
    // scripts are blocked and donating stops, so leave a trace. Not remembered:
    // one failed read must not break the page until the next restart.
    console.warn(`[csp] no prerendered /${locale}/donate; relying on the nonce alone`);
    return [];
  }
}

export function withDonateCsp(request: NextRequest, locale: string): NextResponse {
  const dev = process.env.NODE_ENV === 'development';
  const csp = donateCsp({
    nonce: randomBytes(16).toString('base64'),
    hashes: dev ? [] : prerenderedHashes(locale),
    gaId: process.env.NEXT_PUBLIC_GA_ID,
    dev,
  });
  // Next reads the nonce from the request header when it renders the page.
  const headers = new Headers(request.headers);
  headers.set('Content-Security-Policy', csp);
  const response = NextResponse.next({ request: { headers } });
  response.headers.set('Content-Security-Policy', csp);
  return response;
}
