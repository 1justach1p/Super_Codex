// Developer utility (not part of the test run): drives the real Claude Code binary through the
// Agent SDK and records the message stream, scrubbed, so the mapper tests can replay real shapes.
//
//   node tests/claude-record.mjs init                 # no prompt is sent; prints account/model info
//   node tests/claude-record.mjs turn <name> <prompt> # one real prompt, recorded to tests/fixtures/claude/<name>.json
//
// Set PROBE_MODEL to choose a model alias (e.g. haiku) and PROBE_MODE for the permission mode.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { query } from '@anthropic-ai/claude-agent-sdk';

const here = path.dirname(fileURLToPath(import.meta.url));
// Start from a clean slate: no gateway overrides and nothing inherited from a parent Claude Code session.
const STRIP = [/^ANTHROPIC_/, /^CLAUDE_CODE_/, /^CLAUDECODE$/, /^CLAUDE_AGENT_SDK_/, /^CLAUDE_PID$/, /^CLAUDE_EFFORT$/, /^CLAUDE_PREVIEW_/];
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !STRIP.some((r) => r.test(k))));

const mode = process.argv[2] ?? 'init';

function scrub(v, key = '') {
  if (typeof v === 'string') {
    if (/^(uuid|session_id|request_id|user_message_uuid|new_conversation_id)$/.test(key)) return `<${key}>`;
    if (key === 'signature' || key === 'data') return v.length > 24 ? `<${key}:${v.length}>` : v;
    return v.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>');
  }
  if (Array.isArray(v)) return v.map((x) => scrub(x, key));
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, /^(email|organization|orgName|orgId|account_uuid|organization_uuid)$/i.test(k) && x ? `<${k}>` : scrub(x, k)]));
  }
  return v;
}

let release;
const hold = new Promise((r) => (release = r));
const queue = [];
let wake;
async function* input() {
  for (;;) {
    while (queue.length) yield queue.shift();
    const next = await Promise.race([new Promise((r) => (wake = r)), hold.then(() => 'end')]);
    if (next === 'end' && !queue.length) return;
  }
}
const send = (text) => {
  queue.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });
  wake?.();
};

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-claude-probe-'));
const calls = [];
const stderr = [];
const q = query({
  prompt: input(),
  options: {
    cwd,
    env,
    model: process.env.PROBE_MODEL || undefined,
    effort: 'low',
    thinking: { type: 'adaptive', display: 'summarized' },
    includePartialMessages: true,
    permissionMode: process.env.PROBE_MODE || 'default',
    persistSession: false,
    settingSources: ['user', 'project', 'local'],
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    stderr: (d) => stderr.push(d),
    canUseTool: async (toolName, toolInput, opts) => {
      calls.push({
        toolName,
        input: toolInput,
        optionKeys: Object.keys(opts),
        suggestions: opts.suggestions,
        title: opts.title,
        displayName: opts.displayName,
        description: opts.description,
        decisionReason: opts.decisionReason,
        blockedPath: opts.blockedPath,
        toolUseID: opts.toolUseID,
      });
      return { behavior: 'allow', updatedInput: toolInput };
    },
  },
});

// The child keeps the working directory open for a moment after it is told to stop.
async function cleanup() {
  for (let i = 0; i < 20; i++) {
    try {
      fs.rmSync(cwd, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

const init = await q.initializationResult();
console.log('account:', JSON.stringify(scrub(init.account)));
console.log(
  'models:',
  JSON.stringify(init.models.map((m) => ({ value: m.value, displayName: m.displayName, description: m.description, resolvedModel: m.resolvedModel, efforts: m.supportedEffortLevels, fast: m.supportsFastMode, adaptive: m.supportsAdaptiveThinking }))),
);
console.log('commands:', init.commands.length, 'output_style:', init.output_style);

if (mode === 'init') {
  release();
  q.close();
  await cleanup();
  process.exit(0);
}

const name = process.argv[3] ?? 'turn';
const prompt = process.argv.slice(4).join(' ');
const recorded = [];
send(prompt);
for await (const msg of q) {
  recorded.push(msg);
  let t = msg.type + (msg.subtype ? `/${msg.subtype}` : '');
  if (msg.type === 'stream_event') t += `:${msg.event.type}${msg.event.delta ? `:${msg.event.delta.type}` : ''}${msg.event.content_block ? `:${msg.event.content_block.type}` : ''}`;
  console.log(t);
  if (msg.type === 'result') break;
}
release();
q.close();
const out = { prompt, cwd: '<cwd>', canUseTool: scrub(calls), messages: scrub(recorded) };
const variants = [cwd, cwd.split('\\').join('\\\\'), cwd.split('\\').join('/')];
let text = JSON.stringify(out, null, 1);
for (const v of variants) text = text.split(v).join('<cwd>');
fs.writeFileSync(path.join(here, 'fixtures', 'claude', `${name}.json`), text);
console.log('recorded', recorded.length, 'messages;', calls.length, 'permission calls; stderr chunks:', stderr.length);
if (stderr.length) console.log('stderr tail:', stderr.join('').slice(-600));
await cleanup();
process.exit(0);
