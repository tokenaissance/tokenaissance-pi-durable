/**
 * `show_file` — put a workspace file in front of the reader.
 *
 * Layer: Frameworks & Drivers.
 *
 * The transcript renders an image inline and links any other file, but the model had
 * no way to know that: `read` refuses images outright ("reading images is not
 * supported"), so the only channels left were `cat` (bytes as mojibake) and an ASCII
 * art trick. This tool exists to be the affordance — its description is where the
 * model learns that referencing a path *is* how you show something here.
 */
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable';

const IMAGE = /\.(png|jpe?g|gif|webp|avif)$/i;

export function createShowFileTool(): ToolRegistration {
  return defineTool({
    name: 'show_file',
    description:
      'Show a file from the conversation workspace to the user. Images (png, jpg, gif, webp, avif) are rendered inline in the transcript; any other file is offered as a link. Use this when the user asks to see a file, or after you create an image. Do not print binary files with cat/od/xxd — the reader cannot read bytes.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description:
            'Path inside the workspace, e.g. "blue_square.png" or "out/report.md".',
        },
        caption: {
          type: 'string',
          description: 'Optional one-line description to show with the file.',
        },
      },
      required: ['path'],
    },
    async execute(args: { path: string; caption?: string }) {
      const path = String(args.path ?? '').trim();
      if (!path) throw new Error('A path is required');
      const caption = args.caption ? String(args.caption) : '';
      return {
        content: [
          {
            type: 'text',
            text: `Shown to the user: ${path}${caption ? ` — ${caption}` : ''}${
              IMAGE.test(path)
                ? ' (rendered inline as an image)'
                : ' (rendered as a link)'
            }`,
          },
        ],
        // The UI reads this to render the preview without guessing from text.
        details: { path, caption, image: IMAGE.test(path) },
      };
    },
  });
}
