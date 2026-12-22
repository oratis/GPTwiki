'use client';

import { BookOpen, Heart } from 'lucide-react';
import Link from '@/components/LocaleLink';
import { useI18n } from '@/lib/i18n/context';
import EmailSubscribe from './EmailSubscribe';

export default function Footer() {
  const { t } = useI18n();

  return (
    <footer className="border-t border-gray-200 bg-gray-50">
      <div className="mx-auto max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
        <div className="flex flex-col gap-6 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <BookOpen className="h-5 w-5 text-blue-600" />
              <span className="font-semibold text-gray-900">{t('header.brandName')}</span>
            </div>
            <p className="max-w-xs text-sm text-gray-500">
              {t('footer.description')}
            </p>
            {/* The header link is hidden on phones, so this is their only way in. */}
            <Link href="/donate" className="inline-flex w-fit items-center gap-1 py-1 text-sm font-medium text-pink-600 hover:text-pink-700">
              <Heart className="h-3.5 w-3.5" />
              {t('header.donate')}
            </Link>
          </div>
          <EmailSubscribe />
        </div>
      </div>
    </footer>
  );
}
