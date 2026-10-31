/**
 * `fetch_url` — read a web page the way a browser sees it.
 *
 * Layer: Frameworks & Drivers.
 *
 * The sandbox has `curl`, which is enough for HTML and JSON and useless for a page
 * that renders its content with JavaScript. This tool launches a remote browser
 * through the Browser Rendering binding, waits for the page, and returns the text
 * as Markdown so the model reads prose and tables instead of a DOM dump.
 *
 * Keyless: the binding is the credential. No API token is stored in the Worker.
 */
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable';
import TurndownService from 'turndown';

import { assertEgressUrl } from '../egress';

/** Hard cap on what one call may return; a page is context, not a download. */
export const MAX_CHARS = 20_000;
/** Navigation budget. Browser Rendering closes an idle session after 60s. */
const NAV_TIMEOUT_MS = 20_000;

/**
 * The tool-local name for the shared policy in `egress.ts`.
 *
 * @deprecated Import `assertEgressUrl` from `../egress` instead: the loaded
 * exec worker's `globalOutbound` has to obey exactly the same rule, and one
 * implementation is the only way that stays true.
 */
export const assertReadableUrl = assertEgressUrl;

/** Markdown, trimmed to the cap, with a note when the cap was hit. */
export function toMarkdown(html: string, limit = MAX_CHARS): string {
  const turndown = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
  });
  turndown.remove(['script', 'style', 'noscript']);
  const markdown = turndown
    .turndown(html)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (markdown.length <= limit) return markdown;
  return `${markdown.slice(0, limit)}\n\n[truncated at ${limit} characters]`;
}

export function createFetchUrlTool(browser: unknown): ToolRegistration {
  const tool = defineTool({
    name: 'fetch_url',
    description:
      'Read one web page as Markdown, rendered the way a browser sees it. Use it for a page whose content is produced by JavaScript (a docs site, a dashboard, a SPA); `curl` already handles plain HTML and JSON. Returns the page title and at most 20,000 characters of Markdown.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Absolute http(s) URL to read.' },
      },
      required: ['url'],
    },
    async execute(args: { url: string }) {
      const url = assertEgressUrl(args.url);
      if (!browser) {
        throw new Error(
          'Browser Rendering is not configured on this deployment (no BROWSER binding), so this page cannot be rendered.'
        );
      }

      // Drive the remote browser through the official wrapper rather than raw
      // CDP: it picks the page target itself, which hand-rolled code got wrong
      // ("Page.enable wasn't found" means the socket was on the browser target).
      const { launch } = await import('@cloudflare/puppeteer');
      const session = await launch(browser as never);
      try {
        const page = await session.newPage();
        await page.goto(url.toString(), {
          waitUntil: 'networkidle2',
          timeout: NAV_TIMEOUT_MS,
        });
        const title = await page.title();
        const body = toMarkdown(await page.content());
        return {
          content: [
            {
              type: 'text' as const,
              text: (title ? `# ${title}\n\n` : '') + body,
            },
          ],
        };
      } finally {
        await session.close().catch(() => {});
      }
    },
  });
  return tool as unknown as ToolRegistration;
}
