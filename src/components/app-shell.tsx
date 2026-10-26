'use client';

// The signed-in application shell: sidebar, nav, user menu, support widget.
//
// Extracted from the settings layout so a second surface — the agent — can live at
// its own path (`/agent`) without being a settings page, while still rendering the
// same chrome. AppSidebar highlights by pathname, so both call sites highlight the
// right entry without passing an "active" flag.
import { Outlet } from '@tanstack/react-router';
import {
  Bot,
  Coins,
  CreditCard,
  Home,
  Key,
  LayoutDashboard,
  LifeBuoy,
  PenLine,
  Receipt,
  User,
} from 'lucide-react';

import { envConfigs } from '@/config';
import { m } from '@/paraglide/messages.js';
import { useGuestPostInfo } from '@/hooks/use-guest-posts';
import { useUserFeatures } from '@/hooks/use-user-features';
import { SupportWidget } from '@/blocks/support-widget';
import { AppLayout } from '@/components/app-layout';
import type { NavItem } from '@/components/app-sidebar';

export function AppShell() {
  const accountGroup = m['settings.nav.group_account']();
  const contentGroup = m['settings.nav.group_content']();
  const features = useUserFeatures();

  const navItems: (NavItem & { show?: boolean })[] = [
    {
      href: '/settings',
      label: m['settings.nav.overview'](),
      icon: LayoutDashboard,
    },
    {
      // Its own surface, not a setting: the agent is where the work happens.
      href: '/agent',
      label: m['settings.nav.agent'](),
      icon: Bot,
    },
    {
      href: '/settings/profile',
      label: m['settings.nav.profile'](),
      icon: User,
      group: accountGroup,
    },
    {
      href: '/settings/credits',
      label: m['settings.nav.credits'](),
      icon: Coins,
      group: accountGroup,
      show: features.credits,
    },
    {
      href: '/settings/billing',
      label: m['settings.nav.billing'](),
      icon: CreditCard,
      group: accountGroup,
      show: features.billing,
    },
    {
      href: '/settings/payments',
      label: m['settings.nav.payments'](),
      icon: Receipt,
      group: accountGroup,
      show: features.payments,
    },
    {
      href: '/settings/apikeys',
      label: m['settings.nav.apikeys'](),
      icon: Key,
      group: accountGroup,
      show: features.apikeys,
    },
    {
      href: '/settings/tickets',
      label: m['settings.nav.tickets'](),
      icon: LifeBuoy,
      group: contentGroup,
      show: features.tickets,
    },
  ].filter((item) => item.show !== false);

  const guestPostInfo = useGuestPostInfo();
  if (guestPostInfo.data?.enabled) {
    navItems.push({
      href: '/settings/guest-posts',
      label: m['settings.nav.guest_posts'](),
      icon: PenLine,
      group: contentGroup,
    });
  }

  const footerNavItems = [
    { href: '/', label: m['common.systems.home'](), icon: Home, newTab: true },
  ];

  return (
    <AppLayout
      navItems={navItems}
      footerNavItems={footerNavItems}
      brand={envConfigs.app_name}
      logo={envConfigs.app_logo}
      brandHref="/settings"
    >
      <Outlet />
      <SupportWidget />
    </AppLayout>
  );
}
