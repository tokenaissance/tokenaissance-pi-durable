/**
 * Input schemas for the blog server functions.
 *
 * The blog's inputs come from the URL, not from a form: a `slug` is looked up as
 * a post key (and, for local posts, spliced into a module key), and `limit`
 * feeds a slice of the list. Both are validated here so a traversal-looking slug
 * or a negative limit is refused by the framework's normal validator path
 * instead of reaching the handler.
 *
 * Client-safe: no server imports. The maximum slug length matches the guest-post
 * rule (3–80 characters of `a-z0-9-`, `normalizeSlug`).
 */
import { z } from 'zod';

/** A blog slug: lowercase letters, digits and dashes, never starting with a dash. */
export const blogSlugSchema = z
  .string()
  .min(1)
  .max(80)
  .regex(
    /^[a-z0-9][a-z0-9-]*$/,
    'slug must be 1-80 characters of a-z, 0-9 and dashes'
  );

/** The locale only selects a local MDX variant; bound it like any other input. */
const localeSchema = z.string().min(2).max(16);

/** `getBlogPostsFn`: the whole list, optionally capped. */
export const blogPostsInputSchema = z.object({
  locale: localeSchema,
  limit: z.number().int().min(1).max(50).optional(),
});

/** `getBlogPostFn`: one published post. */
export const blogPostInputSchema = z.object({
  slug: blogSlugSchema,
  locale: localeSchema,
});

/** `getBlogPreviewFn`: one unpublished guest post. */
export const blogPreviewInputSchema = z.object({ slug: blogSlugSchema });
