'use client';

import { useState } from 'react';

import { useSession } from '@/core/auth/client';
import { Link } from '@/core/i18n/navigation';
import { envConfigs } from '@/config';
import { cn } from '@/lib/utils';
import { m } from '@/paraglide/messages.js';
import { LocaleSelector } from '@/components/locale-selector';
import { SiteUserMenu } from '@/components/site-user-menu';
import { ThemeToggle } from '@/components/theme-toggle';
import { buttonVariants } from '@/components/ui/button';

export interface NavLink {
  href: string;
  label: string;
  /** Open in a new tab. Off-site (http) hrefs always open in a new tab. */
  external?: boolean;
}

/** Off-site URLs render as plain <a>; internal paths use the locale-aware Link. */
const isExternalHref = (href: string) => /^https?:\/\//.test(href);

/**
 * N9 · Edge-aligned minimal.
 *
 * Wordmark hard-left, actions hard-right, no inline link row. The links live
 * in one disclosure panel, so the public nav keeps the quiet paper rhythm
 * instead of the wordmark / link-cluster / CTA bar every SaaS template ships.
 */
export function SiteHeader({ navLinks }: { navLinks?: NavLink[] }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const { data: session } = useSession();
  const user = session?.user;

  return (
    <header className="bg-background">
      <div className="mx-auto flex h-20 max-w-6xl items-center justify-between px-4 sm:px-6">
        <Link href="/" className="flex shrink-0 items-center">
          <span className="font-serif text-xl">{envConfigs.app_name}</span>
        </Link>

        <div className="flex items-center gap-2 sm:gap-4">
          <button
            type="button"
            className="text-muted-foreground hover:text-foreground min-h-11 px-2 text-sm font-medium transition-colors sm:min-h-9"
            aria-expanded={menuOpen}
            aria-controls="site-menu"
            onClick={() => setMenuOpen((open) => !open)}
          >
            {menuOpen ? 'Close' : 'Menu'}
          </button>
          {!user && (
            <Link
              href="/settings"
              className={cn(
                buttonVariants(),
                'hidden min-h-11 gap-1.5 sm:inline-flex sm:min-h-0'
              )}
            >
              {m['common.nav.get_started']()}
            </Link>
          )}
          {user && (
            <SiteUserMenu
              name={user.name || 'User'}
              email={user.email}
              image={user.image}
            />
          )}
        </div>
      </div>

      {menuOpen && (
        <div id="site-menu" className="border-border border-t">
          <div className="mx-auto flex max-w-6xl flex-col gap-2 px-4 py-4 sm:px-6">
            <nav className="flex flex-col">
              {navLinks?.map((link) =>
                isExternalHref(link.href) ? (
                  <a
                    key={link.href}
                    href={link.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-muted-foreground hover:bg-accent hover:text-foreground flex min-h-11 items-center rounded-md px-3 text-sm transition-colors"
                    onClick={() => setMenuOpen(false)}
                  >
                    {link.label}
                  </a>
                ) : (
                  <Link
                    key={link.href}
                    href={link.href}
                    target={link.external ? '_blank' : undefined}
                    className="text-muted-foreground hover:bg-accent hover:text-foreground flex min-h-11 items-center rounded-md px-3 text-sm transition-colors"
                    onClick={() => setMenuOpen(false)}
                  >
                    {link.label}
                  </Link>
                )
              )}
            </nav>
            <div className="border-border mt-1 flex items-center gap-2 border-t pt-3">
              <LocaleSelector />
              <ThemeToggle />
              <div className="flex-1" />
              {!user && (
                <Link
                  href="/settings"
                  className={cn(
                    buttonVariants(),
                    'min-h-11 gap-1.5 sm:min-h-0'
                  )}
                  onClick={() => setMenuOpen(false)}
                >
                  {m['common.nav.get_started']()}
                </Link>
              )}
            </div>
          </div>
        </div>
      )}
    </header>
  );
}
