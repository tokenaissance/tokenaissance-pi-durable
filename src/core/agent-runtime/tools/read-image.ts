/**
 * `read_image` — hand the picture itself to the model.
 *
 * Layer: Frameworks & Drivers.
 *
 * pi's `read` sniffs a PNG and refuses: "reading images is not supported". That left
 * `cat` as the only way to answer "show me the image", so the transcript filled with
 * bytes. pi-ai does carry images — `ToolResultMessage.content` is
 * `(TextContent | ImageContent)[]` — and the model in front of it accepts them, so the
 * tool returns the file as an image block and the model *sees* it.
 *
 * Same as any other reading tool: the bytes come from the conversation workspace
 * through pi's `ExecutionEnv`, so the path rules are the ones `read` already enforces.
 */
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable';

const MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
};

/** One image per call; a 2 MB cap keeps a screenshot from eating the context. */
const MAX_BYTES = 2 * 1024 * 1024;

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function createReadImageTool(): ToolRegistration {
  return defineTool({
    name: 'read_image',
    // Reading a file changes nothing, so an interrupted call may rerun after
    // recovery — unlike `bash`, whose side effects are unknown.
    replay: 'safe',
    description:
      'Open an image from the workspace and look at it. Supports png, jpg, jpeg, gif, webp and avif up to 2 MB. Use it when the user asks what an image shows, or to check an image you just produced; do not use `cat` or `read` on an image.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Path inside the workspace, e.g. "chart.png".',
        },
      },
      required: ['path'],
    },
    async execute(args: { path: string }, api) {
      const path = String(args.path ?? '').trim();
      const extension = path.split('.').pop()?.toLowerCase() ?? '';
      const mimeType = MIME[extension];
      if (!mimeType) {
        throw new Error(
          `Not an image: ${path}. Supported: ${Object.keys(MIME).join(', ')}`
        );
      }

      const env = api.env;
      if (!env)
        throw new Error('No execution environment for this conversation');

      // `context` is unused by the container environment; the tool API does not
      // thread one, and the env reads a path, not a conversation.
      const result = await env.readBinaryFile(path, {} as never);
      if (!result.ok) {
        throw new Error(`Could not read ${path}: ${result.error.message}`);
      }
      const bytes = result.value;
      if (bytes.byteLength > MAX_BYTES) {
        throw new Error(
          `${path} is ${Math.round(bytes.byteLength / 1024)} KB; the limit is 2 MB. Downscale it first (e.g. with python3 or ImageMagick).`
        );
      }

      return {
        content: [
          { type: 'text' as const, text: `Image: ${path} (${mimeType})` },
          {
            type: 'image' as const,
            data: toBase64(bytes),
            mimeType,
          },
        ],
        details: { path, mimeType, bytes: bytes.byteLength },
      };
    },
  });
}
