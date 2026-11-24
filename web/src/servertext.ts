// What the server says in English, said in the user's language.
//
// The server writes its notices, the reason of a failed turn and the reason of an approval as
// plain English sentences (they are also what the model itself is told). The ones a user meets
// are recognised here — by their code when they carry one, by their wording otherwise — and
// given in the interface's language. Anything not recognised is shown as it came.

import './i18n/server.ts';
import './i18n/worktree.ts';

type T = (key: string, vars?: Record<string, string | number>) => string;

/** Sentences that wrap the provider's own words, which stay as they are (and may be one of ours). */
const WRAPPED: [RegExp, string][] = [
  [/^Authentication failed: ([\s\S]*)$/, 'err.auth'],
  [/^The provider refused this request \(403\): ([\s\S]*)$/, 'err.refused'],
  [/^The account is out of quota or credit: ([\s\S]*)$/, 'err.quota'],
  [/^Rate limited: ([\s\S]*)$/, 'err.rateLimit'],
  [/^The conversation is too long for this model: ([\s\S]*)$/, 'err.contextWindow'],
  [/^The endpoint or model was not found: ([\s\S]*)$/, 'err.notFound'],
];

/** Whole sentences, word for word. */
const EXACT: Record<string, string> = {
  'OFFICIAL_ACCOUNT_UNAVAILABLE': 'srv.officialAccountUnavailable',
  'OFFICIAL_MODEL_UNAVAILABLE': 'srv.officialModelUnavailable',
  'The official account needs to be reconnected in Settings → Providers.': 'srv.officialAccountUnavailable',
  'The workspace for this conversation no longer exists.': 'err.workspaceGone',
  'WORKTREE_REMOVED': 'err.worktreeRemoved',
  'This runtime cannot compact conversations.': 'err.cannotCompact',
  'The response ended without a final message.': 'srv.noFinal',
  'The model returned an empty summary.': 'srv.emptySummary',
  'The response stream ended before the model produced anything.': 'srv.emptyStream',
  'The response ended without a finish reason.': 'srv.noFinish',
  'The conversation no longer fits in the model context window.': 'srv.noFit',
  'Response has no body': 'srv.noBody',
  'Endpoint not found': 'srv.endpointNotFound',
  'Gemini reported a failed interaction.': 'srv.geminiFailed',
  'Cannot derive the model-listing URL from this full URL; set a models URL instead.': 'srv.noListUrl',
  'No model-listing endpoint found': 'srv.noListEndpoint',
  'Base URL is empty': 'srv.baseUrlEmpty',
  'Model listing is not available': 'srv.noListing',
};

/** Sentences with a name, a number or a path in them: the capture groups fill the placeholders in order. */
const SHAPED: [RegExp, string, string[]][] = [
  [/^The workspace folder does not exist: ([\s\S]*)$/, 'err.folderMissing', ['path']],
  [/^The “([^”]*)” runtime is not available\.$/, 'err.engineMissing', ['engine']],
  [/^Cannot reach (\S+) \(([\s\S]*)\)$/, 'srv.unreachable', ['host', 'detail']],
  [/^Cannot reach (\S+): ([\s\S]*)$/, 'srv.unreachable', ['host', 'detail']],
  [/^No data from the provider for (\d+)s$/, 'srv.idle', ['s']],
  [/^Stream interrupted: ([\s\S]*)$/, 'srv.interrupted', ['detail']],
  [/^The provider stopped the response: ([\s\S]*)$/, 'srv.stopped', ['detail']],
  [/^Gemini produced an invalid tool call \(([\s\S]*)\)\.$/, 'srv.geminiBadCall', ['detail']],
  [/^No API key configured for “([^”]*)”\.$/, 'srv.noKey', ['name']],
  [/^No base URL configured for “([^”]*)”\.$/, 'srv.noBaseUrl', ['name']],
  [/^The built-in engine does not speak “([^”]*)”\.$/, 'srv.noProtocol', ['type']],
  [/^Invalid full request URL: ([\s\S]*)$/, 'srv.badFullUrl', ['url']],
  [/^Listing models timed out after (\d+)s$/, 'srv.listTimeout', ['s']],
  [/^The model list at (\S+) is not JSON$/, 'srv.listNotJson', ['url']],
];

function shaped(text: string, table: [RegExp, string, string[]][], t: T): string | undefined {
  for (const [re, key, names] of table) {
    const m = re.exec(text);
    if (m) return t(key, Object.fromEntries(names.map((n, i) => [n, m[i + 1]])));
  }
  return undefined;
}

/** Why a turn failed. The provider's own words (the part after the colon) stay as they are. */
export function errorText(text: string, t: T): string {
  for (const [re, key] of WRAPPED) {
    const m = re.exec(text);
    // What follows the colon is the provider's message, or one of ours ("No API key configured…").
    if (m) return t(key, { detail: errorText(m[1], t) });
  }
  const key = EXACT[text];
  if (key) return t(key);
  return shaped(text, SHAPED, t) ?? text;
}

/** Why a tool call ended without finishing. */
export function toolErrorText(text: string, t: T): string {
  if (text === 'Cut off by the output limit') return t('srv.tool.cutOff');
  if (text === 'The request failed before this call completed') return t('srv.tool.requestFailed');
  return errorText(text, t);
}

/** A notice in the conversation. */
export function noticeText(code: string | undefined, text: string, t: T): string {
  let m: RegExpExecArray | null;
  switch (code) {
    case 'RETRY':
      m = /^([\s\S]*) — retrying in (\d+)s \((\d+)\/(\d+)\)$/.exec(text);
      return m ? t('notice.retry', { error: errorText(m[1], t), s: m[2], n: m[3], max: m[4] }) : text;
    case 'REFUSAL':
      m = /^The model declined to continue: ([\s\S]*)$/.exec(text);
      return m ? t('notice.refusalDetail', { detail: m[1] }) : /^The model declined to continue/.test(text) ? t('notice.refusal') : text;
    case 'FILTERED':
      m = /^The provider filtered the response \(([\s\S]*)\)\.$/.exec(text);
      return m ? t('notice.filteredDetail', { detail: m[1] }) : /^The provider filtered the response\.$/.test(text) ? t('notice.filtered') : text;
    case 'MAX_TOKENS':
      return t('notice.maxTokens');
    case 'MAX_STEPS':
      m = /(\d+) steps/.exec(text);
      return m ? t('notice.maxSteps', { n: m[1] }) : text;
    case 'SESSION_LOST':
      return t('notice.sessionLost');
    default:
      if (text === 'There is nothing to compact yet.') return t('notice.nothingToCompact');
      return shaped(text, OUTSIDE_NOTICES, t) ?? text;
  }
}

/** What the server says about an outside client's session (those clients are off unless switched on). */
const OUTSIDE_NOTICES: [RegExp, string, string[]][] = [
  [/^(.+?) does not offer the model “([^”]*)”; it keeps using “([^”]*)”\.$/, 'srv.modelNotOffered', ['client', 'model', 'current']],
  [/^(.+?) could not reopen its previous session \(([\s\S]*)\)\. A new session was started; it receives the conversation so far as a text record instead of its own memory of it\.$/, 'srv.acpReopenFailed', ['client', 'detail']],
  [/^(.+?) cannot reopen earlier sessions after a restart\. A new session was started; it receives the conversation so far as a text record instead of its own memory of it\.$/, 'srv.acpNoReopen', ['client']],
  [/^This conversation continues in a new (.+?) session, which receives the earlier messages as a text record\.$/, 'srv.acpNewSession', ['client']],
  [/^(.+?) declined to continue with this request\.$/, 'srv.acpRefusal', ['client']],
  [/^(.+?) stopped: the model reached its output token limit\.$/, 'srv.acpMaxTokens', ['client']],
  [/^(.+?) stopped: it reached its limit of model requests for one turn\.$/, 'srv.acpMaxRequests', ['client']],
  [/^Codex switched this turn from (\S+) to (\S+) \(([\s\S]*)\)\.$/, 'srv.codexReroutedWhy', ['from', 'to', 'reason']],
  [/^Codex switched this turn from (\S+) to (\S+?)\.$/, 'srv.codexRerouted', ['from', 'to']],
  [/^Codex started a review\.$/, 'srv.codexReview', []],
  [/^The MCP server “([^”]*)” asked for form input, which Super Codex cannot show; the request was declined\.$/, 'srv.codexElicitation', ['name']],
  [/^The earlier Codex session could not be resumed \(([\s\S]*)\); continuing in a new one\.$/, 'srv.codexResume', ['detail']],
  [/^The provider changed, so Codex starts a new session for this conversation\.$/, 'srv.codexNewSession', []],
];

/** Why a tool call waits for the user's approval. */
export function approvalReason(text: string, t: T): string {
  if (text === 'network') return t('approval.reason.network');
  if (text === 'read-only mode') return t('approval.reason.readonly');
  if (text === 'This command could cause irreversible damage.') return t('approval.reason.catastrophic');
  const m = /^outside the workspace: ([\s\S]*)$/.exec(text);
  return m ? t('approval.reason.outside', { path: m[1] }) : text;
}

/** Requests the server turns down, word for word. */
const REFUSED: Record<string, string> = {
  'The agent is busy': 'err.busy',
  'Stop the running turn before restoring files.': 'err.restoreBusy',
  'Message is empty': 'err.emptyMessage',
  'This request is no longer waiting for an answer': 'approval.expired',
  'There is no snapshot for this point of the conversation.': 'rewind.restore.unavailable',
  'A file or folder with that name already exists': 'files.exists',
  'The file changed on disk since it was opened': 'files.conflict',
  'Not a git repository': 'git.noRepo',
  'There are no changes to describe.': 'commit.cleanTitle',
  'Commit message is required': 'srv.commitMessageRequired',
  'No API-based model is configured to write commit messages.': 'srv.noCommitModel',
  'Workspace not found': 'srv.workspaceNotFound',
  'Thread not found': 'srv.threadNotFound',
  'Conversation not found': 'srv.threadNotFound',
  'Session not found': 'srv.sessionNotFound',
  'Message not found': 'srv.messageNotFound',
  'Provider not found': 'srv.providerNotFound',
  'MCP server not found': 'srv.mcpNotFound',
  'Schedule not found': 'schedule.err.missing',
  'A workspace is required': 'schedule.err.workspace',
  'A prompt is required': 'schedule.err.prompt',
  'File not found': 'srv.fileNotFound',
  'Not found': 'srv.notFound',
  'Unknown model': 'srv.unknownModel',
  'Path is a directory': 'srv.isDirectory',
  'Path is outside the workspace': 'srv.outsideWorkspace',
  'Path is outside the repository': 'srv.outsideRepo',
  'The destination already exists': 'srv.destinationExists',
  'Refusing to delete the workspace root': 'srv.workspaceRoot',
  'Invalid folder name': 'srv.badFolderName',
  'A folder path is required': 'srv.folderRequired',
  'Empty upload': 'srv.emptyUpload',
  'The recording is empty': 'srv.emptyRecording',
  'The file is empty': 'srv.emptyFile',
  'Bad attachment id': 'srv.badAttachment',
  'Request body too large': 'srv.tooLarge',
  'Request body must be JSON': 'srv.notJson',
  'Method not allowed': 'srv.badRequest',
  'Invalid decision': 'srv.badRequest',
  'Unknown operation': 'srv.badRequest',
  'Too many attempts. Try again in a few minutes.': 'srv.tooManyAttempts',
  'Invalid or expired pairing code': 'srv.badPairingCode',
  'This device is not paired yet': 'srv.notPaired',
  'Cross-origin request blocked': 'srv.crossOrigin',
  'Cross-site request blocked': 'srv.crossOrigin',
  'Unknown host': 'srv.unknownHost',
  'This file is not a conversation log or export this importer understands.': 'srv.unknownFormat',
  'URL cannot be empty': 'srv.urlEmpty',
  'Only http and https URLs are allowed': 'srv.httpOnly',
  'Provider type is required': 'srv.typeRequired',
  'Choose a model to test': 'srv.chooseModel',
  'Invalid User-Agent': 'srv.badUserAgent',
  'The server name may only contain letters, digits, “_” and “-” (at most 48 characters).': 'srv.mcpName',
  'Give either a command (local server) or a URL (remote server).': 'srv.mcpEither',
  'A command is required for a local server.': 'srv.mcpCommand',
  'The server URL must start with http:// or https://.': 'srv.mcpUrl',
  'This runtime signs in through its own command line.': 'srv.signInCli',
  'This runtime signs out through its own command line.': 'srv.signOutCli',
};

const REFUSED_SHAPED: [RegExp, string, string[]][] = [
  [/^Committed (\S+), but push failed: ([\s\S]*)$/, 'commit.pushFailed', ['hash', 'error']],
  [/^Not a folder: ([\s\S]*)$/, 'srv.notFolder', ['path']],
  [/^Cannot read directory: ([\s\S]*)$/, 'srv.cannotReadDir', ['detail']],
  [/^Cannot open folder: ([\s\S]*)$/, 'srv.cannotOpenFolder', ['detail']],
  [/^Invalid URL: ([\s\S]*)$/, 'srv.badUrl', ['url']],
  [/^Invalid header name: ([\s\S]*)$/, 'srv.badHeaderName', ['name']],
  [/^Invalid value for header ([\s\S]*)$/, 'srv.badHeaderValue', ['name']],
  [/^At most (\d+) endpoints per provider$/, 'srv.maxEndpoints', ['n']],
  [/^(.+?) signs out through its own command line\.$/, 'srv.signOutCliNamed', ['client']],
  [/^(.+?) does not offer a sign-in method over ACP; sign in with its own command line\.$/, 'srv.noAcpSignIn', ['client']],
  [/^(.+?) is not installed\. Install it with `([^`]*)`\.$/, 'srv.notInstalled', ['client', 'command']],
  [/^Could not open a terminal window\. Run `([^`]*)` yourself, then refresh\.$/, 'srv.noTerminal', ['command']],
];

/** A request the server turned down, for the message shown in passing. */
export function refusalText(code: string | undefined, message: string, t: T): string {
  if (code === 'RUNTIME_OFF') return t('err.runtimeOff');
  if (code === 'STALE') return t('approval.expired');
  // Worktrees (Codex's Local / Worktree): Git's own words, when there are any, follow ours.
  if (code?.startsWith('WORKTREE_')) {
    const at = message.indexOf(': ');
    return t(`srv.${code}`, { detail: at >= 0 ? message.slice(at + 2) : '' }).trim();
  }
  const key = REFUSED[message];
  if (key) return t(key);
  return shaped(message, REFUSED_SHAPED, t) ?? errorText(message, t);
}
