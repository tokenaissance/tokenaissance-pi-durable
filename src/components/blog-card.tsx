import { Calendar } from 'lucide-react';

import { Link } from '@/core/i18n/navigation';

export type BlogCardProps = {
  /**
   * Heading level for the title. A card listed under a page `h1` is an `h2`;
   * under a section `h2` it is an `h3`. Getting this wrong skips a level in the
   * outline, which is what the blog index did.
   */
  headingLevel?: 2 | 3;
  href: string;
  title: string;
  description?: string;
  image?: string;
  date?: string;
  authorName?: string;
  authorImage?: string;
  /** Small label above the title, e.g. "Sponsored". */
  badge?: string;
};

export function BlogCard({
  href,
  title,
  description,
  image,
  date,
  authorName,
  authorImage,
  badge,
  headingLevel = 3,
}: BlogCardProps) {
  const Heading = headingLevel === 2 ? 'h2' : 'h3';
  return (
    <Link
      href={href}
      className="group border-border bg-card hover:border-foreground/20 relative flex flex-col overflow-hidden rounded-2xl border transition-all hover:shadow-sm"
    >
      {image && (
        <img
          src={image}
          alt={title}
          width={640}
          height={360}
          loading="lazy"
          className="aspect-video w-full object-cover object-center"
        />
      )}
      <div className="flex flex-1 flex-col gap-3 p-6">
        {badge && (
          <span className="text-muted-foreground border-border w-fit rounded-full border px-2 py-0.5 text-[11px] font-medium tracking-wide uppercase">
            {badge}
          </span>
        )}
        <Heading className="leading-snug font-medium group-hover:underline group-hover:underline-offset-4">
          {title}
        </Heading>
        {description && (
          <p className="text-muted-foreground line-clamp-3 text-sm leading-relaxed">
            {description}
          </p>
        )}
        <div className="text-muted-foreground mt-auto flex items-center gap-2 pt-2 text-xs">
          {date && (
            <span className="inline-flex items-center gap-1.5">
              <Calendar className="size-3.5" />
              {date}
            </span>
          )}
          <span className="flex-1" />
          {(authorName || authorImage) && (
            <span className="inline-flex items-center gap-2">
              {authorImage && (
                <img
                  src={authorImage}
                  alt={authorName || ''}
                  width={20}
                  height={20}
                  loading="lazy"
                  className="size-5 rounded-full object-cover"
                />
              )}
              {authorName}
            </span>
          )}
        </div>
      </div>
    </Link>
  );
}
