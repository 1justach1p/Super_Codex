// Checks the requests the built-in engine builds against vendors' live APIs, without an account.
//
// Some APIs look at the body of a request before they look at the key:
//   · Google (generateContent) validates the JSON against its schema: a wrong field name, nesting
//     or type is refused with "Invalid JSON payload…";
//   · xAI deserialises the body into its typed request: a known field with the wrong shape is
//     refused with "Failed to deserialize the JSON body…" (unknown fields are ignored there, so
//     this proves the shape of what xAI reads, not that it reads every field).
// Only a well-formed request gets as far as "API key not valid". So with a key that is plainly
// not one, every request shape the adapters can produce is sent, and the answer tells which of
// the two it was. Nothing is generated and nothing is billed.
//
// A control request with a deliberately wrong field runs first for each API: if that is not
// refused for the field, the API checks the key first and nothing can be concluded (true of
// Google's Interactions endpoint, of OpenAI, Anthropic, Zhipu and MiniMax).
//
//   node scripts/check-live-schema.ts [gemini] [grok]

import type { ModelFamily, Provider, ProviderType, Settings, ToolProfile } from '../shared/types.ts';
import { streamModel } from '../server/engines/native/protocols/index.ts';
import type { HistoryMsg, ModelRequest, ToolSpec } from '../server/engines/native/protocols/types.ts';
import { quirksFor } from '../server/engines/native/protocols/types.ts';
import { resolveShell } from '../server/engines/native/tools/shell.ts';
import { toolsFor } from '../server/engines/native/tools/profiles.ts';

const NOT_A_KEY = 'not-a-real-key';
const settings = { proxy: { mode: 'env' }, shell: 'auto' } as Settings;
const toolSet = (profile: ToolProfile): ToolSpec[] => toolsFor(profile, { shell: resolveShell(settings), freeform: false }).map((b) => b.spec);
const user = (text: string): HistoryMsg => ({ role: 'user', parts: [{ t: 'text', text }] });

interface Target {
  name: string;
  type: ProviderType;
  base: string;
  options?: Record<string, string>;
  family: ModelFamily;
  profile: ToolProfile;
  models: string[];
  /** A request with one deliberately wrong field, and what the refusal must mention. */
  control: { url: string; headers: Record<string, string>; body: unknown; mentions: RegExp };
  /** The answer a well-formed request gets when only the key is wrong. */
  keyRefusal: RegExp;
  /** Tool names of this vendor's vocabulary to use in the synthetic history. */
  read: string;
  shell: string;
}

const TARGETS: Record<string, Target> = {
  gemini: {
    name: 'Google Gemini · generateContent',
    type: 'gemini',
    base: 'https://generativelanguage.googleapis.com',
    options: { geminiApi: 'generate' },
    family: 'gemini',
    profile: 'gemini',
    models: ['gemini-2.5-pro', 'gemini-3.5-flash'],
    control: {
      url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent',
      headers: { 'x-goog-api-key': NOT_A_KEY },
      body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }], thisFieldDoesNotExist: 1 },
      mentions: /thisFieldDoesNotExist/,
    },
    keyRefusal: /API key not valid|API_KEY_INVALID/i,
    read: 'read_file',
    shell: 'run_shell_command',
  },
  grok: {
    name: 'xAI Grok · Responses',
    type: 'openai-responses',
    base: 'https://api.x.ai/v1',
    family: 'grok',
    profile: 'grok',
    models: ['grok-4.5', 'grok-4.7'],
    control: {
      url: 'https://api.x.ai/v1/responses',
      headers: { authorization: `Bearer ${NOT_A_KEY}` },
      body: { model: 'grok-4.7', input: 'hi', reasoning: { effort: 7 } },
      mentions: /reasoning\.effort/,
    },
    keyRefusal: /Incorrect API key/i,
    read: 'read_file',
    shell: 'run_terminal_command',
  },
  'grok-chat': {
    name: 'xAI Grok · Chat Completions',
    type: 'openai-chat',
    base: 'https://api.x.ai/v1',
    family: 'grok',
    profile: 'grok',
    models: ['grok-4.7'],
    control: {
      url: 'https://api.x.ai/v1/chat/completions',
      headers: { authorization: `Bearer ${NOT_A_KEY}` },
      body: { model: 'grok-4.7', messages: 'not-a-list' },
      mentions: /messages/,
    },
    keyRefusal: /Incorrect API key/i,
    read: 'read_file',
    shell: 'run_terminal_command',
  },
};

interface Case {
  name: string;
  history: HistoryMsg[];
  tools: boolean;
  effort: string | null;
  purpose?: ModelRequest['purpose'];
  maxOutput?: number;
  webSearch?: boolean;
}

function cases(t: Target, model: string): Case[] {
  /** A round this vendor's own model produced (its reasoning artefacts ride along), with results. */
  const own: HistoryMsg[] = [
    {
      role: 'assistant',
      origin: { protocol: t.type, providerId: 'pv_check', model },
      parts: [
        { t: 'reasoning', text: 'I will look at the file first.', data: t.type === 'gemini' ? { thoughtSignature: 'c2lnbmF0dXJl' } : { summary: [{ type: 'summary_text', text: 'I will look at the file first.' }], encrypted_content: 'b3BhcXVl' } },
        { t: 'text', text: 'Let me check.' },
        { t: 'tool_call', id: 'call_1', name: t.read, args: { file_path: 'README.md' }, data: t.type === 'gemini' ? { thoughtSignature: 'c2lnbmF0dXJl' } : undefined },
        { t: 'tool_call', id: 'call_2', name: t.shell, args: { command: 'ls' } },
      ],
    },
    { role: 'tool', callId: 'call_1', name: t.read, output: '# Readme' },
    { role: 'tool', callId: 'call_2', name: t.shell, output: 'README.md src', isError: false },
  ];
  /** The same round as another vendor's model left it (a conversation continued here). */
  const foreign: HistoryMsg[] = [
    {
      role: 'assistant',
      origin: { protocol: 'anthropic', providerId: 'pv_other', model: 'claude-opus-5-5' },
      parts: [
        { t: 'reasoning', text: 'Reading the file.', data: { signature: 'opaque-to-others' } },
        { t: 'tool_call', id: 'toolu_9', name: 'Bash', args: { command: 'cat README.md' } },
      ],
    },
    { role: 'tool', callId: 'toolu_9', name: 'Bash', output: 'cat: README.md: No such file', isError: true },
  ];
  return [
    { name: 'plain text', history: [user('hi')], tools: false, effort: null },
    { name: 'title request', history: [user('hi')], tools: false, effort: null, purpose: 'title' },
    { name: 'with the vendor tool set', history: [user('hi')], tools: true, effort: 'high' },
    { name: 'lowest effort', history: [user('hi')], tools: true, effort: 'low' },
    { name: 'thinking off, capped output', history: [user('hi')], tools: true, effort: 'off', maxOutput: 4096 },
    { name: 'with its own web search', history: [user('hi')], tools: true, effort: 'high', webSearch: true },
    { name: 'after its own tool calls', history: [user('look'), ...own, user('go on')], tools: true, effort: 'medium' },
    { name: "after another vendor's tool calls", history: [user('look'), ...foreign, user('go on')], tools: true, effort: 'high' },
  ];
}

const wanted = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const picked = (wanted.length ? wanted : ['gemini', 'grok']).flatMap((w) => Object.keys(TARGETS).filter((k) => k === w || k.startsWith(`${w}-`)));
let bad = 0;
let inconclusive = 0;
for (const key of picked) {
  const t = TARGETS[key];
  console.log(`── ${t.name} (${t.base})`);
  const control = await fetch(t.control.url, { method: 'POST', headers: { 'content-type': 'application/json', ...t.control.headers }, body: JSON.stringify(t.control.body), signal: AbortSignal.timeout(40_000) })
    .then((r) => r.text())
    .catch((e) => `request failed: ${e instanceof Error ? e.message : e}`);
  if (!t.control.mentions.test(control)) {
    inconclusive++;
    console.log(`   control failed: this API did not refuse a malformed body before the key, so nothing can be concluded. It answered: ${control.split(/\s+/).join(' ').slice(0, 200)}`);
    console.log('');
    continue;
  }
  console.log('   control: a malformed field is refused by name before the key is looked at');
  const tools = toolSet(t.profile);
  for (const model of t.models) {
    for (const c of cases(t, model)) {
      const provider = { id: 'pv_check', name: t.name, type: t.type, enabled: true, baseUrl: t.base, apiKey: NOT_A_KEY, proxy: 'auto', models: [], options: t.options } as unknown as Provider;
      const req: ModelRequest = { provider, model: { id: model, family: t.family, profile: t.profile }, system: 'You are a coding agent.', history: c.history, tools: c.tools ? tools : [], effort: c.effort, fast: false, cacheKey: 'check', signal: AbortSignal.timeout(40_000), settings, purpose: c.purpose, maxOutput: c.maxOutput, webSearch: c.webSearch };
      const q = quirksFor(provider, model);
      q.drop.clear();
      let verdict = '';
      try {
        for await (const ev of streamModel(req)) if (ev.type === 'done') verdict = 'unexpected: the request was answered';
      } catch (e) {
        const msg = e instanceof Error ? e.message.split(/\s+/).join(' ') : String(e);
        if (t.keyRefusal.test(msg)) verdict = 'well-formed (stopped at the key check)';
        else {
          bad++;
          verdict = `REFUSED: ${msg.slice(0, 240)}`;
        }
      }
      // A parameter the adapter had to take out to get through counts as a finding too.
      if (q.drop.size) {
        bad++;
        verdict += ` — but only after dropping: ${[...q.drop].join(', ')}`;
      }
      console.log(`   ${model.padEnd(18)} ${c.name.padEnd(34)} ${verdict}`);
    }
  }
  console.log('');
}
console.log(bad ? `${bad} request shape(s) were refused.` : inconclusive === picked.length ? 'Nothing could be checked.' : 'Every request shape that could be checked passed.');
process.exit(bad ? 1 : 0);
