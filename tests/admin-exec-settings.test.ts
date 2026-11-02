// The admin page is schema-driven: a row that is not in `getSettings()` is
// invisible no matter how good the server resolver is, and a row whose label
// keys are missing renders as a raw key. Neither failure shows up in the route
// test, so pin both here.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

const root = join(import.meta.dirname, '..');

test('the exec CPU budget is a visible number setting in the Code Execution group', async () => {
  const { getSettings } = await import('../src/modules/config/settings');
  const row = getSettings().find((s) => s.name === 'agent_exec_cpu_ms');
  assert.ok(row, 'agent_exec_cpu_ms must be registered');
  assert.equal(row.type, 'number');
  assert.equal(row.group, 'agent_exec');
  assert.equal(row.tab, 'user');
  assert.equal(row.defaultValue, '2000');
  for (const sibling of ['agent_exec_enabled', 'agent_exec_allowlist']) {
    assert.ok(
      getSettings().some((s) => s.name === sibling),
      `${sibling} must stay in the same group`
    );
  }
});

test('both locales label the row and explain the precedence', async () => {
  for (const locale of ['en', 'zh']) {
    const raw = await readFile(
      join(root, 'messages', `${locale}.json`),
      'utf8'
    );
    const messages = JSON.parse(raw);
    for (const key of [
      'admin.settings.fields.agent_exec_cpu_ms',
      'admin.settings.tips.agent_exec_cpu_ms',
    ]) {
      assert.equal(
        typeof messages[key],
        'string',
        `${locale}: ${key} must exist`
      );
      assert.ok(
        messages[key].length > 8,
        `${locale}: ${key} must say something`
      );
    }
  }
});
