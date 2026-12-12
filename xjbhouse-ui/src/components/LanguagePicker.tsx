import { useState } from 'react';
import { GlobeAltIcon } from '@heroicons/react/20/solid';
import { chooseLocale, tr, useLocale, type UiLocale } from '../i18n';
import { HSegmented } from './ui';

// Names stay in their own languages so the user can always switch back.
const options: Array<{ id: UiLocale; label: string }> = [
  { id: 'zh', label: '简体中文' },
  { id: 'en', label: 'English' },
  { id: 'ja', label: '日本語' },
  { id: 'ko', label: '한국어' },
];

export function LanguagePicker({ welcome = false }: { welcome?: boolean }) {
  const locale = useLocale();
  const [failed, setFailed] = useState(false);
  const label = tr('界面语言');
  return (
    <div className="max-w-full">
      <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1.5">
        {welcome && (
          <span className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-zinc-800 dark:text-zinc-100">
            <GlobeAltIcon className="size-4" aria-hidden="true" />
            {label}
          </span>
        )}
        <HSegmented ariaLabel={label} value={locale} items={options} onChange={next => {
          setFailed(false);
          void chooseLocale(next).catch(() => setFailed(true));
        }} />
      </div>
      {failed && <p role="alert" className="mt-1 text-xs text-amber-700 dark:text-amber-300">
        {{ zh: '语言切换或同步失败，请重试。', en: 'Couldn’t switch or sync the language. Try again.',
          ja: '言語の変更または同期に失敗しました。再試行してください。', ko: '언어 변경 또는 동기화에 실패했습니다. 다시 시도하세요.' }[locale]}
      </p>}
    </div>
  );
}
