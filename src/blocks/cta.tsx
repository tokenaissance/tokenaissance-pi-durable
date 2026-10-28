import { ArrowRight } from 'lucide-react';

import { Link } from '@/core/i18n/navigation';
import { cn } from '@/lib/utils';
import { m } from '@/paraglide/messages.js';
import { buttonVariants } from '@/components/ui/button';

export function CTA() {
  return (
    <section className="px-4 pb-20 sm:pb-24">
      <div className="mx-auto max-w-5xl">
        <div className="rounded-xl border p-6 sm:p-10">
          <h2 className="max-w-2xl font-serif text-4xl leading-[1.1] font-medium tracking-tight sm:text-5xl">
            {m['landing.cta.headline']()}
          </h2>
          <p className="text-muted-foreground mt-5 max-w-2xl text-base leading-relaxed sm:text-lg">
            {m['landing.cta.subheadline']()}
          </p>
          <div className="mt-8">
            <Link
              href="/settings"
              className={cn(
                buttonVariants({ size: 'lg' }),
                'min-h-11 gap-2 sm:min-h-0'
              )}
            >
              {m['landing.cta.button']()}
              <ArrowRight className="size-4" />
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}
