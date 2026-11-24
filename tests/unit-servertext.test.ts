import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { approvalReason, errorText, noticeText, refusalText, toolErrorText } from '../web/src/servertext.ts';

// The server words its notices and failures in English. A user of the Chinese or French
// interface meets them when something goes wrong — a relay out of credit, a rate limit — which
// is exactly when a sentence in another language is least welcome. The sentences below are the
// server's own, copied from where it writes them; if the server rewords one, the matching test
// here is where to find out.

/** Stands in for the catalogue: shows which key was chosen and what was filled in. */
const t = (key: string, vars?: Record<string, string | number>) => `${key}${vars ? ' ' + JSON.stringify(vars) : ''}`;

test('why a turn failed: the kind of failure is translated, the provider’s own words are kept', () => {
  assert.equal(errorText('Rate limited: 429 Too Many Requests', t), 'err.rateLimit {"detail":"429 Too Many Requests"}');
  assert.equal(errorText('Authentication failed: Invalid API key', t), 'err.auth {"detail":"Invalid API key"}');
  assert.equal(errorText('The provider refused this request (403): This group does not allow /v1/messages dispatch', t), 'err.refused {"detail":"This group does not allow /v1/messages dispatch"}');
  assert.equal(errorText('The account is out of quota or credit: insufficient balance', t), 'err.quota {"detail":"insufficient balance"}');
  assert.equal(errorText('The conversation is too long for this model: 1200000 > 1000000', t), 'err.contextWindow {"detail":"1200000 > 1000000"}');
  assert.equal(errorText('The endpoint or model was not found: model not found', t), 'err.notFound {"detail":"model not found"}');
  assert.equal(errorText('The workspace for this conversation no longer exists.', t), 'err.workspaceGone');
  assert.equal(errorText('The workspace folder does not exist: D:\\gone', t), 'err.folderMissing {"path":"D:\\\\gone"}');
  assert.equal(errorText('The “codex” runtime is not available.', t), 'err.engineMissing {"engine":"codex"}');
  assert.equal(errorText('This runtime cannot compact conversations.', t), 'err.cannotCompact');
  // Whatever else an endpoint answers is shown as it came, never swallowed.
  assert.equal(errorText('upstream connect error or disconnect/reset before headers', t), 'upstream connect error or disconnect/reset before headers');
});

test('notices in the conversation', () => {
  assert.equal(noticeText('RETRY', 'Rate limited: slow down — retrying in 20s (2/6)', t), 'notice.retry {"error":"err.rateLimit {\\"detail\\":\\"slow down\\"}","s":"20","n":"2","max":"6"}');
  assert.equal(noticeText('REFUSAL', 'The model declined to continue with this request.', t), 'notice.refusal');
  assert.equal(noticeText('REFUSAL', 'The model declined to continue: policy', t), 'notice.refusalDetail {"detail":"policy"}');
  assert.equal(noticeText('FILTERED', 'The provider filtered the response.', t), 'notice.filtered');
  assert.equal(noticeText('FILTERED', 'The provider filtered the response (content_filter).', t), 'notice.filteredDetail {"detail":"content_filter"}');
  assert.equal(noticeText('MAX_TOKENS', 'The response reached the output limit.', t), 'notice.maxTokens');
  assert.equal(noticeText('MAX_STEPS', 'Stopped after 200 steps without reaching a final answer.', t), 'notice.maxSteps {"n":"200"}');
  assert.equal(noticeText('SESSION_LOST', 'The previous Claude Code session could not be resumed, so a new one was started.', t), 'notice.sessionLost');
  assert.equal(noticeText(undefined, 'There is nothing to compact yet.', t), 'notice.nothingToCompact');
  // A notice written by an outside client, or one not known here, is shown as it came.
  assert.equal(noticeText('CODEX_WARNING', 'something Codex said', t), 'something Codex said');
  assert.equal(noticeText('RETRY', 'worded another way', t), 'worded another way');
});

test('why a tool call waits for approval', () => {
  assert.equal(approvalReason('network', t), 'approval.reason.network');
  assert.equal(approvalReason('read-only mode', t), 'approval.reason.readonly');
  assert.equal(approvalReason('This command could cause irreversible damage.', t), 'approval.reason.catastrophic');
  assert.equal(approvalReason('outside the workspace: C:\\Windows\\hosts', t), 'approval.reason.outside {"path":"C:\\\\Windows\\\\hosts"}');
  assert.equal(approvalReason('some other reason', t), 'some other reason');
});

test('a request the server turned down', () => {
  assert.equal(refusalText('RUNTIME_OFF', 'This client is switched off. Switch it on under Settings → Runtimes first.', t), 'err.runtimeOff');
  assert.equal(refusalText('STALE', 'This request is no longer waiting for an answer', t), 'approval.expired');
  assert.equal(refusalText(undefined, 'The agent is busy', t), 'err.busy');
  assert.equal(refusalText(undefined, 'Stop the running turn before restoring files.', t), 'err.restoreBusy');
  assert.equal(refusalText(undefined, 'Message is empty', t), 'err.emptyMessage');
  assert.equal(refusalText(undefined, 'Thread not found', t), 'srv.threadNotFound');
  assert.equal(refusalText(undefined, 'Committed 1a2b3c4, but push failed: rejected', t), 'commit.pushFailed {"hash":"1a2b3c4","error":"rejected"}');
  // A refusal worded like a failed turn ("Cannot reach …") is read the same way.
  assert.equal(refusalText(undefined, 'Cannot reach api.example.com: fetch failed', t), 'srv.unreachable {"host":"api.example.com","detail":"fetch failed"}');
  assert.equal(refusalText(undefined, 'Something nobody planned for', t), 'Something nobody planned for');
});

test('a reason inside a reason is read too', () => {
  assert.equal(errorText('Authentication failed: No API key configured for “Relay”.', t), 'err.auth {"detail":"srv.noKey {\\"name\\":\\"Relay\\"}"}');
  assert.equal(noticeText('RETRY', 'Cannot reach api.example.com (fetch failed: other side closed) — retrying in 4s (1/6)', t), 'notice.retry {"error":"srv.unreachable {\\"host\\":\\"api.example.com\\",\\"detail\\":\\"fetch failed: other side closed\\"}","s":"4","n":"1","max":"6"}');
  assert.equal(toolErrorText('Cut off by the output limit', t), 'srv.tool.cutOff');
  assert.equal(toolErrorText('Rate limited: slow down', t), 'err.rateLimit {"detail":"slow down"}');
});

// ───────────── against the real catalogues and the server's real words ─────────────

/** Every sentence recognised above, as the server writes it (a sample value where it fills one in). */
const SAID: { said: string; fixed: string; as: 'error' | 'tool' | 'notice' | 'refusal' }[] = [
  ...[
    'The response ended without a final message.',
    'The model returned an empty summary.',
    'The response stream ended before the model produced anything.',
    'The response ended without a finish reason.',
    'The conversation no longer fits in the model context window.',
    'Response has no body',
    'Endpoint not found',
    'Gemini reported a failed interaction.',
    'Cannot derive the model-listing URL from this full URL; set a models URL instead.',
    'No model-listing endpoint found',
    'Base URL is empty',
    'Model listing is not available',
    'The workspace for this conversation no longer exists.',
    'This runtime cannot compact conversations.',
  ].map((said) => ({ said, fixed: said, as: 'error' as const })),
  { said: 'Cannot reach api.example.com (socket hang up)', fixed: 'Cannot reach ${host} (${detail})', as: 'error' },
  { said: 'No data from the provider for 120s', fixed: 'No data from the provider for ', as: 'error' },
  { said: 'Stream interrupted: terminated', fixed: 'Stream interrupted: ', as: 'error' },
  { said: 'The provider stopped the response: length', fixed: 'The provider stopped the response: ', as: 'error' },
  { said: 'Gemini produced an invalid tool call (MALFORMED_FUNCTION_CALL).', fixed: 'Gemini produced an invalid tool call (', as: 'error' },
  { said: 'No API key configured for “Relay”.', fixed: 'No API key configured for “', as: 'error' },
  { said: 'No base URL configured for “Relay”.', fixed: 'No base URL configured for “', as: 'error' },
  { said: 'The built-in engine does not speak “codex”.', fixed: 'The built-in engine does not speak “', as: 'error' },
  { said: 'Invalid full request URL: https://x', fixed: 'Invalid full request URL: ', as: 'error' },
  { said: 'Listing models timed out after 20s', fixed: 'Listing models timed out after ', as: 'error' },
  { said: 'The model list at https://x/v1/models is not JSON', fixed: 'The model list at ', as: 'error' },
  { said: 'The workspace folder does not exist: D:\\gone', fixed: 'The workspace folder does not exist: ', as: 'error' },
  { said: 'Cut off by the output limit', fixed: 'Cut off by the output limit', as: 'tool' },
  { said: 'The request failed before this call completed', fixed: 'The request failed before this call completed', as: 'tool' },
  { said: 'There is nothing to compact yet.', fixed: 'There is nothing to compact yet.', as: 'notice' },
  { said: 'Gemini CLI does not offer the model “x”; it keeps using “y”.', fixed: 'does not offer the model “', as: 'notice' },
  { said: 'Gemini CLI could not reopen its previous session (gone (404)). A new session was started; it receives the conversation so far as a text record instead of its own memory of it.', fixed: ' could not reopen its previous session (', as: 'notice' },
  { said: 'Gemini CLI cannot reopen earlier sessions after a restart. A new session was started; it receives the conversation so far as a text record instead of its own memory of it.', fixed: ' cannot reopen earlier sessions after a restart. A new session was started; it receives the conversation so far as a text record instead of its own memory of it.', as: 'notice' },
  { said: 'This conversation continues in a new Gemini CLI session, which receives the earlier messages as a text record.', fixed: ' session, which receives the earlier messages as a text record.', as: 'notice' },
  { said: 'Gemini CLI declined to continue with this request.', fixed: ' declined to continue with this request.', as: 'notice' },
  { said: 'Gemini CLI stopped: the model reached its output token limit.', fixed: ' stopped: the model reached its output token limit.', as: 'notice' },
  { said: 'Gemini CLI stopped: it reached its limit of model requests for one turn.', fixed: ' stopped: it reached its limit of model requests for one turn.', as: 'notice' },
  { said: 'Codex switched this turn from gpt-5.5 to gpt-5.5-mini.', fixed: 'Codex switched this turn from ${p.fromModel} to ${p.toModel}', as: 'notice' },
  { said: 'Codex switched this turn from gpt-5.5 to gpt-5.5-mini (capacity).', fixed: 'Codex switched this turn from ${p.fromModel} to ${p.toModel}', as: 'notice' },
  { said: 'Codex started a review.', fixed: 'Codex started a review.', as: 'notice' },
  { said: 'The MCP server “jira” asked for form input, which Super Codex cannot show; the request was declined.', fixed: '” asked for form input, which Super Codex cannot show; the request was declined.', as: 'notice' },
  { said: 'The earlier Codex session could not be resumed (gone); continuing in a new one.', fixed: 'The earlier Codex session could not be resumed (', as: 'notice' },
  { said: 'The provider changed, so Codex starts a new session for this conversation.', fixed: 'The provider changed, so Codex starts a new session for this conversation.', as: 'notice' },
  ...[
    'The agent is busy',
    'Stop the running turn before restoring files.',
    'Message is empty',
    'There is no snapshot for this point of the conversation.',
    'A file or folder with that name already exists',
    'The file changed on disk since it was opened',
    'Not a git repository',
    'There are no changes to describe.',
    'Commit message is required',
    'No API-based model is configured to write commit messages.',
    'Workspace not found',
    'Thread not found',
    'Conversation not found',
    'Session not found',
    'Message not found',
    'Provider not found',
    'MCP server not found',
    'Schedule not found',
    'A workspace is required',
    'A prompt is required',
    'File not found',
    'Not found',
    'Unknown model',
    'Path is a directory',
    'Path is outside the workspace',
    'Path is outside the repository',
    'The destination already exists',
    'Refusing to delete the workspace root',
    'Invalid folder name',
    'A folder path is required',
    'Empty upload',
    'The recording is empty',
    'The file is empty',
    'Bad attachment id',
    'Request body too large',
    'Request body must be JSON',
    'Method not allowed',
    'Invalid decision',
    'Unknown operation',
    'Too many attempts. Try again in a few minutes.',
    'Invalid or expired pairing code',
    'This device is not paired yet',
    'Cross-origin request blocked',
    'Cross-site request blocked',
    'Unknown host',
    'This file is not a conversation log or export this importer understands.',
    'URL cannot be empty',
    'Only http and https URLs are allowed',
    'Provider type is required',
    'Choose a model to test',
    'Invalid User-Agent',
    'The server name may only contain letters, digits, “_” and “-” (at most 48 characters).',
    'Give either a command (local server) or a URL (remote server).',
    'A command is required for a local server.',
    'The server URL must start with http:// or https://.',
    'This runtime signs in through its own command line.',
    'This runtime signs out through its own command line.',
  ].map((said) => ({ said, fixed: said, as: 'refusal' as const })),
  { said: 'Committed 1a2b3c4, but push failed: rejected', fixed: ', but push failed: ', as: 'refusal' },
  { said: 'Not a folder: D:\\x', fixed: 'Not a folder: ', as: 'refusal' },
  { said: 'Cannot read directory: EPERM', fixed: 'Cannot read directory: ', as: 'refusal' },
  { said: 'Cannot open folder: EPERM', fixed: 'Cannot open folder: ', as: 'refusal' },
  { said: 'Invalid URL: x', fixed: 'Invalid URL: ', as: 'refusal' },
  { said: 'Invalid header name: x y', fixed: 'Invalid header name: ', as: 'refusal' },
  { said: 'Invalid value for header X-Y', fixed: 'Invalid value for header ', as: 'refusal' },
  { said: 'At most 8 endpoints per provider', fixed: ' endpoints per provider', as: 'refusal' },
  { said: 'Cannot reach api.example.com: fetch failed', fixed: 'Cannot reach ${hostOf(provider.baseUrl)}: ', as: 'refusal' },
  { said: 'Gemini CLI signs out through its own command line.', fixed: ' signs out through its own command line.', as: 'refusal' },
  { said: 'Gemini CLI does not offer a sign-in method over ACP; sign in with its own command line.', fixed: ' does not offer a sign-in method over ACP; sign in with its own command line.', as: 'refusal' },
  { said: 'Gemini CLI is not installed. Install it with `npm i -g @google/gemini-cli`.', fixed: ' is not installed. Install it with \\`', as: 'refusal' },
  { said: 'Could not open a terminal window. Run `gemini` yourself, then refresh.', fixed: 'Could not open a terminal window. Run \\`', as: 'refusal' },
];

function serverSource(): string {
  const root = fileURLToPath(new URL('../server/', import.meta.url));
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : e.name.endsWith('.ts') ? [fs.readFileSync(path.join(dir, e.name), 'utf8')] : []));
  return walk(root).join('\n');
}

test('the sentences recognised here are the ones the server writes', () => {
  // If the server rewords a sentence, the client no longer recognises it and shows English.
  const src = serverSource();
  assert.deepEqual(
    SAID.filter((s) => !src.includes(s.fixed)).map((s) => s.fixed),
    [],
  );
});

test('every sentence the server writes is shown in Chinese and in French', async () => {
  (globalThis as { document?: unknown }).document ??= { documentElement: {} };
  const i18n = await import('../web/src/i18n/index.ts');
  for (const c of ['core', 'panel', 'mcp', 'views', 'settings', 'server']) await import(`../web/src/i18n/${c}.ts`);
  const show = (s: (typeof SAID)[number]) =>
    s.as === 'error' ? errorText(s.said, i18n.t) : s.as === 'tool' ? toolErrorText(s.said, i18n.t) : s.as === 'notice' ? noticeText(undefined, s.said, i18n.t) : refusalText(undefined, s.said, i18n.t);
  const problems: string[] = [];
  try {
    for (const lang of ['en', 'zh-CN', 'fr'] as const) {
      i18n.setLocale(lang);
      for (const s of SAID) {
        const shown = show(s);
        if (/^[a-z]+\.[\w.]+/.test(shown)) problems.push(`${lang}: “${s.said}” shows the key ${shown}`);
        else if (lang === 'zh-CN' && !/[\u4e00-\u9fff]/.test(shown)) problems.push(`zh-CN: “${s.said}” is shown as “${shown}”`);
        else if (lang === 'fr' && shown === s.said) problems.push(`fr: “${s.said}” is shown in English`);
      }
    }
  } finally {
    i18n.setLocale('en');
  }
  assert.deepEqual(problems, []);
});
