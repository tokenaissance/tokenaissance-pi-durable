// The blog server functions validate their input before the handler runs.
//
// `inputValidator` accepts a Standard Schema; the framework's server path calls
// `schema['~standard'].validate(data)` and throws on issues (`execValidator` in
// @tanstack/start-client-core). The server function is compiled by Vite, so it
// has no `serverFn` here — the validator still runs, and the handler (and its
// dynamic imports) does not, which is exactly the property under test.
//
// No application modules are imported before the schemas are needed: importing
// the server-fn module is safe now that the MDX glob is imported from inside the
// handlers rather than at module load.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const { getBlogPostFn, getBlogPostsFn, getBlogPreviewFn } =
  await import('../src/content/posts/server');

type ServerFn = {
  __executeServer(opts: {
    data: unknown;
  }): Promise<{ error?: Error; result?: unknown }>;
};

/**
 * The framework's server path for one call.
 *
 * `createServerFn` reads its context from an AsyncLocalStorage it installs on
 * `globalThis` under this symbol, so a test can supply the minimum the
 * middleware reads (`request`, `contextAfterGlobalMiddlewares`).
 */
async function callServerFn(
  fn: unknown,
  data: unknown
): Promise<{ error?: Error; result?: unknown }> {
  const storage = (globalThis as Record<symbol, unknown>)[
    Symbol.for('tanstack-start:start-storage-context')
  ] as
    | {
        run<T>(context: unknown, fn: () => Promise<T>): Promise<T>;
      }
    | undefined;
  assert.ok(storage, 'createServerFn installs the Start context storage');
  return storage.run(
    {
      contextAfterGlobalMiddlewares: {},
      request: new Request('http://localhost/blog'),
    },
    () => (fn as ServerFn).__executeServer({ data })
  );
}

async function assertRejected(
  fn: unknown,
  data: unknown,
  pattern: RegExp
): Promise<void> {
  const { error } = await callServerFn(fn, data);
  assert.ok(error, `expected ${JSON.stringify(data)} to be rejected`);
  assert.match(String(error.message), pattern);
}

async function assertAccepted(fn: unknown, data: unknown): Promise<void> {
  const { error } = await callServerFn(fn, data);
  assert.equal(error, undefined, `expected ${JSON.stringify(data)} to pass`);
}

test('a slug that is not a plain lowercase key is rejected', async () => {
  // `../` walks out of the key space; `%2F` is an encoded separator that would
  // reach the lookup unchanged; the rest cannot name a blog post.
  for (const slug of [
    '../etc/passwd',
    '..%2F..%2Fetc',
    'a%2Fb',
    '%2F',
    'Upper-Case',
    'with_underscore',
    '-leading-dash',
    '',
    'a'.repeat(81),
  ]) {
    await assertRejected(
      getBlogPostFn,
      { slug, locale: 'en' },
      /slug|string|too_big/
    );
  }

  // The preview lookup validates the same slug.
  await assertRejected(getBlogPreviewFn, { slug: '../draft' }, /slug/);
});

test('a limit outside 1..50 is rejected', async () => {
  for (const limit of [-1, 0, 51, 3.5, Number.NaN]) {
    await assertRejected(
      getBlogPostsFn,
      { locale: 'en', limit },
      /limit|int|number/
    );
  }
});

test('valid blog inputs still pass the validator', async () => {
  await assertAccepted(getBlogPostsFn, { locale: 'en' });
  await assertAccepted(getBlogPostsFn, { locale: 'en', limit: 1 });
  await assertAccepted(getBlogPostsFn, { locale: 'en', limit: 50 });
  await assertAccepted(getBlogPostFn, {
    slug: 'what-is-tokenaissance',
    locale: 'en',
  });
  await assertAccepted(getBlogPreviewFn, { slug: 'a-post-2' });
});
