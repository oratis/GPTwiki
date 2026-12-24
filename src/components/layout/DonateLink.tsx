'use client';

import type { ComponentProps } from 'react';
import { useI18n } from '@/lib/i18n/context';
import { localeHref } from '@/lib/i18n/links';

/**
 * A plain <a> on purpose. A Content-Security-Policy belongs to the document, so
 * arriving through next/link would show the wallet address with no policy at
 * all. Every link to /donate must use this; scripts/test-donate-csp.ts checks.
 */
export default function DonateLink(props: Omit<ComponentProps<'a'>, 'href'>) {
  const { locale } = useI18n();
  return <a {...props} href={localeHref(locale, '/donate')} />;
}
