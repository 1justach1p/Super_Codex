import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandTitle } from '../server/util.ts';

// A command's row shows the command — its first line. A script passed on the following lines
// (a here-document, a long pipeline broken over lines) is not run together into one unreadable
// line: an ellipsis says there is more, and opening the row shows it.

test('a command over several lines is named by its first line', () => {
  assert.equal(commandTitle("wine --version && python3 - <<'PY'\nprint('ok')\nPY"), "wine --version && python3 - <<'PY'…");
  assert.equal(commandTitle('ls -la'), 'ls -la');
  assert.equal(commandTitle('\n\n  git   status  \n'), 'git status');
  assert.equal(commandTitle('a\r\nb'), 'a…');
  assert.equal(commandTitle(''), '');
  assert.equal(commandTitle('x'.repeat(500)).length, 400);
  assert.equal(commandTitle(`${'x'.repeat(500)}\nmore`).endsWith('……'), false, 'one ellipsis, not two');
});
