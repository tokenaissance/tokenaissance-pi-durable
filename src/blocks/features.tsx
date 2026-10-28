import {
  Coins,
  CreditCard,
  FileText,
  Globe,
  ShieldCheck,
  Users,
  type LucideIcon,
} from 'lucide-react';

import { tDynamic } from '@/core/i18n/dynamic';
import { m } from '@/paraglide/messages.js';

export function Features() {
  const features: { key: string; icon: LucideIcon }[] = [
    { key: 'auth', icon: ShieldCheck },
    { key: 'payment', icon: CreditCard },
    { key: 'rbac', icon: Users },
    { key: 'i18n', icon: Globe },
    { key: 'cms', icon: FileText },
    { key: 'credits', icon: Coins },
  ];

  return (
    <section id="features" className="px-4 py-20 sm:py-28">
      <div className="mx-auto max-w-5xl">
        <div className="mb-12 max-w-xl">
          <h2 className="font-serif text-4xl font-normal tracking-tight sm:text-5xl">
            {m['landing.features.title']()}
          </h2>
          <p className="text-muted-foreground mt-5 text-base leading-relaxed">
            {m['landing.features.description']()}
          </p>
        </div>
        {/* A divided index, not six equal cards: the 3×2 feature grid is the
            template tell. The hairline carries the rhythm instead. */}
        <div className="grid gap-x-10 sm:grid-cols-2">
          {features.map(({ key, icon: Icon }) => (
            <div key={key} className="border-border flex gap-4 border-b py-6">
              <Icon
                className="text-muted-foreground mt-1 size-4 shrink-0"
                strokeWidth={1.75}
              />
              <div className="min-w-0 space-y-1.5">
                <h3 className="font-medium">
                  {tDynamic(`landing.features.${key}.title`)}
                </h3>
                <p className="text-muted-foreground text-sm leading-relaxed">
                  {tDynamic(`landing.features.${key}.description`)}
                </p>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
