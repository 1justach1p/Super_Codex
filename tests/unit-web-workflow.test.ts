import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GitStatus, Workspace } from '../shared/types.ts';
import { discardDeletesFile, repoPrefix, repoToWs, restoreLineEndings, visibleDirs } from '../web/src/components/panel/files.ts';
import { isFileHref, locate, mediaPath } from '../web/src/filepath.ts';
import { highlight, resolveLang } from '../web/src/highlight.ts';
import { findModel, matchesModel } from '../web/src/modelPicker.ts';
import { questionAnswers } from '../web/src/questionAnswers.ts';
import type { ModelChoice } from '../web/src/store.ts';

test('model selection never guesses a relay, including IDs with their own vendor prefix', () => {
  const choices = ['First', 'Second'].map((name, i) => ({
    provider: { id: `p${i}`, name }, model: { id: 'vendor/model-1', name: 'Model One' },
    ref: { providerId: `p${i}`, modelId: 'vendor/model-1' },
  })) as ModelChoice[];
  assert.equal(findModel(choices, 'vendor/model-1'), undefined);
  assert.equal(findModel(choices, 'Model One'), undefined);
  assert.equal(findModel(choices, 'Second/vendor/model-1'), choices[1]);
  assert.equal(findModel(choices, 'p0/model one'), choices[0]);
  assert.equal(findModel(choices.slice(1), ' vendor/model-1 '), choices[1]);
  assert.equal(matchesModel(choices[0], 'first model-1'), true);
  assert.equal(matchesModel(choices[0], 'Second/vendor/model-1'), false);
});

test('media paths keep hashes in folder names and reject network locations consistently', () => {
  assert.equal(mediaPath('C#/chart.png'), 'C#/chart.png');
  assert.equal(mediaPath('file:///C:/C%23/chart.png#view'), 'C:/C#/chart.png');
  assert.equal(mediaPath('docs/shot%231.png?raw=1'), 'docs/shot#1.png');
  for (const value of ['%2F%2Fother/share/file.png', 'file:%2F%2Fother/share/file.png', '\\\\other\\share\\pic.png']) {
    assert.equal(isFileHref(value), false);
    assert.equal(mediaPath(value), null);
  }
  assert.equal(locate('C:/project/../other/file.ts', 'C:/project').rel, null);
  assert.equal(locate('/project/../other/file.ts', '/project').rel, null);
});

test('file editor preserves CRLF and mixed separators when changing or inserting lines', () => {
  assert.equal(restoreLineEndings('one\r\ntwo\r\n', 'one\nchanged\n'), 'one\r\nchanged\r\n');
  const original = 'one\r\ntwo\nthree\rfour';
  assert.equal(restoreLineEndings(original, 'one\nnew\nthree\nfour'), 'one\r\nnew\nthree\rfour');
  assert.equal(restoreLineEndings(original, 'zero\none\ntwo\nthree\nfour'), 'zero\r\n' + original);
});

test('folder expansion refreshes open descendants, and repo paths prefer the physical prefix', () => {
  const open = new Set(['a', 'a/b', 'a/b/c', 'other', 'a/closed/child']);
  assert.deepEqual(visibleDirs(open, 'a'), ['a', 'a/b', 'a/b/c']);
  const prefix = repoPrefix({ path: 'D:/linked' } as Workspace, { root: 'C:/actual', workspacePrefix: 'packages/app' } as GitStatus);
  assert.equal(repoToWs('packages/app/main.ts', prefix), 'main.ts');
  assert.equal(repoToWs('packages/other/main.ts', prefix), null);
  for (const status of ['??', 'A ', ' A', 'R ', 'C ']) assert.equal(discardDeletesFile(status), true);
  for (const status of [' M', ' D', 'M ']) assert.equal(discardDeletesFile(status), false);
});

test('question summaries keep blank lines in prompts and free-form answers', () => {
  const questions = [{ question: 'One\n\nA second paragraph?' }, { question: 'Two?' }];
  const reply = 'One\n\nA second paragraph?\n→ Yes\n\nSome context.\n\nTwo?\n→ No';
  assert.deepEqual(questionAnswers(reply, questions), [{ ...questions[0], answer: 'Yes\n\nSome context.' }, { ...questions[1], answer: 'No' }]);
  assert.deepEqual(questionAnswers(reply.replace('\n\nSome context.', ''), []), [{ ...questions[0], answer: 'Yes' }, { ...questions[1], answer: 'No' }]);
});

test('code fence metadata does not disable highlighting', () => {
  assert.equal(resolveLang('ts title="index.ts"'), 'typescript');
  assert.equal(highlight('const x = 1;', 'js extra'), highlight('const x = 1;', 'js'));
});
