import { ArrowRight } from 'lucide-react';

import { Link } from '@/core/i18n/navigation';
import { envConfigs } from '@/config';
import { cn } from '@/lib/utils';
import { m } from '@/paraglide/messages.js';
import { buttonVariants } from '@/components/ui/button';

export function Hero() {
  return (
    <section className="relative isolate flex flex-col items-center justify-center overflow-hidden px-4 pt-24 pb-20 sm:pt-40 sm:pb-32">
      <div className="relative max-w-3xl space-y-8 text-center">
        {/* The name was a tracked-caps eyebrow above the headline — the default
            AI-SaaS hero shape. It reads as the first words of the sentence now,
            which is where a wordmark belongs when the headline is one line of
            prose. */}
        {/* One step down from 5xl/6xl/7xl: the name adds nine characters, and a
            52-character sentence at 72 px fills a third of the viewport. */}
        <h1 className="text-foreground font-serif text-4xl leading-[1.15] font-normal tracking-tight sm:text-5xl lg:text-6xl">
          <span className="text-muted-foreground">{envConfigs.app_name}</span>
          <span className="text-muted-foreground/60"> — </span>
          {m['landing.hero.headline']()}
        </h1>
        <p className="text-muted-foreground mx-auto max-w-2xl text-lg leading-relaxed sm:text-xl">
          {m['landing.hero.subheadline']()}
        </p>

        <div className="flex items-center justify-center gap-3 pt-4">
          <Link
            href="/pricing"
            className={cn(
              buttonVariants({ size: 'lg' }),
              'h-12 gap-2 rounded-full px-8'
            )}
          >
            {m['landing.hero.cta']()}
            <ArrowRight className="size-4" />
          </Link>
        </div>
      </div>
    </section>
  );
}
