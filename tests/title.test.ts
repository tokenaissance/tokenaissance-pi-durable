// Conversation titles: the first prompt, minus the parts that are not a name.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { deriveTitle } from '@/modules/agent/domain/title';

test('prose prompts survive almost whole', () => {
  const title = deriveTitle(
    'Write three short paragraphs about why a transcript should keep its scroll position.'
  );
  // 60 characters, cut at a word boundary — not mid-word, not mid-command.
  assert.equal(
    title,
    'Write three short paragraphs about why a transcript should…'
  );
});

test('a prompt that is a command keeps its readable head, not a hex blob', () => {
  const title = deriveTitle(
    `Run exactly: python3 -c "open('inline.png','wb').write(bytes.fromhex('89504e470d0a1a0a0000000d49484452000000080000000808020000004b6d29dc000000114944415478da63f8cfc080ff3f0048ff3fc1cc0077000e0000000049454e44ae426082'))". Then reply with exactly one line.`
  );
  assert.ok(!/89504e/.test(title), `hex leaked into the title: ${title}`);
  // The instruction is not the name: the title starts at the command itself.
  assert.match(title, /^python3 -c/);
  assert.ok(title.length <= 61, `too long: ${title.length}`);
});

test('fenced blocks are dropped, short inline code is kept', () => {
  assert.equal(
    deriveTitle(
      '```\nnpm run build\n```\nThen tell me why `next build` is slow'
    ),
    'Then tell me why next build is slow'
  );
});

test('a title never ends mid-word', () => {
  const long =
    'Antidisestablishmentarianism pneumonoultramicroscopicsilicovolcanoconiosis and more words';
  const title = deriveTitle(long, 40);
  assert.ok(title.endsWith('…'));
  assert.ok(!/ [a-z]{1,2}…$/.test(title));
});

test('an empty or code-only prompt still yields something', () => {
  assert.equal(deriveTitle('```\nls -la\n```'), 'ls -la');
  assert.equal(deriveTitle('   '), '');
});

test('a redirect survives: the title is not a markdown document', () => {
  // `>` was stripped globally once, turning a shell redirect into a different command.
  const title = deriveTitle(
    "Run exactly: printf 'hello' > greeting.txt && cat greeting.txt"
  );
  assert.match(title, /printf 'hello' > greeting\.txt/);
});
