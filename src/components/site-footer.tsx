import type { ComponentType, SVGProps } from 'react';

import { Link } from '@/core/i18n/navigation';
import { envConfigs } from '@/config';
import { cn } from '@/lib/utils';
import { LocaleSelector } from '@/components/locale-selector';

export interface FooterColumn {
  title: string;
  /**
   * external: open in a new tab. Off-site (http) hrefs always open in a new tab.
   * onClick: render a button instead of a link (e.g. "Cookie settings").
   */
  links: {
    label: string;
    href?: string;
    external?: boolean;
    onClick?: () => void;
  }[];
}

/** Off-site URLs render as plain <a>; internal paths use the locale-aware Link. */
const isExternalHref = (href: string) => /^https?:\/\//.test(href);

export interface FooterSocial {
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  href: string;
  label: string;
}

export function SiteFooter({
  tagline,
  columns,
  socials,
  copyright,
}: {
  tagline?: string;
  columns?: FooterColumn[];
  socials?: FooterSocial[];
  copyright?: string;
}) {
  const year = new Date().getFullYear();

  return (
    <footer className="bg-night text-night-ink">
      <div className="mx-auto max-w-7xl px-6 pt-14 pb-6 sm:px-10 sm:pt-16 lg:px-16">
        {tagline && (
          <p className="text-night-ink mb-12 w-full font-serif text-3xl leading-[1.15] tracking-tight sm:text-4xl">
            {tagline}
          </p>
        )}

        {columns && columns.length > 0 && (
          <div
            className={cn(
              'grid gap-x-8 gap-y-10 sm:gap-x-12',
              columns.length === 2
                ? 'grid-cols-2'
                : columns.length === 3
                  ? 'grid-cols-2 sm:grid-cols-3'
                  : columns.length === 4
                    ? 'grid-cols-2 sm:grid-cols-4'
                    : 'grid-cols-2 sm:grid-cols-3 lg:grid-cols-5'
            )}
          >
            {columns.map((col) => (
              <div key={col.title} className="space-y-5">
                <p className="text-night-ink text-[13px] font-semibold tracking-wide">
                  {col.title}
                </p>
                <ul className="space-y-2">
                  {col.links.map((link) => (
                    <li key={link.label}>
                      {link.onClick || !link.href ? (
                        <button
                          type="button"
                          onClick={link.onClick}
                          className="text-night-ink/60 hover:text-night-ink inline-flex min-h-11 items-center text-sm transition-colors sm:min-h-0"
                        >
                          {link.label}
                        </button>
                      ) : isExternalHref(link.href) ? (
                        <a
                          href={link.href}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-night-ink/60 hover:text-night-ink inline-flex min-h-11 items-center text-sm transition-colors sm:min-h-0"
                        >
                          {link.label}
                        </a>
                      ) : (
                        <Link
                          href={link.href}
                          target={link.external ? '_blank' : undefined}
                          className="text-night-ink/60 hover:text-night-ink inline-flex min-h-11 items-center text-sm transition-colors sm:min-h-0"
                        >
                          {link.label}
                        </Link>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}

        {/* Socials + language row */}
        <div className="mt-8 flex flex-col gap-6 sm:flex-row sm:items-center sm:justify-between">
          {socials && socials.length > 0 ? (
            <div className="flex items-center gap-5">
              {socials.map((s) => (
                <a
                  key={s.label}
                  href={s.href}
                  aria-label={s.label}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-night-ink/70 hover:text-night-ink flex size-11 items-center justify-center transition-colors sm:size-auto"
                >
                  <s.icon className="size-[18px]" />
                </a>
              ))}
            </div>
          ) : (
            <div />
          )}
          <LocaleSelector
            variant="pill"
            className="border-night-ink/25 text-night-ink/80 hover:bg-night-ink/5 hover:text-night-ink"
          />
        </div>

        {/* Bottom bar */}
        <div className="border-night-ink/15 mt-6 flex flex-col gap-3 border-t pt-5 sm:flex-row sm:items-center sm:justify-between">
          <span className="text-night-ink/60 text-sm">
            {copyright ||
              `© ${year} ${envConfigs.app_name}. All rights reserved.`}
          </span>
        </div>
      </div>
    </footer>
  );
}
