import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CommandInfo } from '../shared/types.ts';
import { dataDir } from './paths.ts';

export interface Skill {
  name: string;
  description: string;
  /** Path of the SKILL.md file. */
  file: string;
  source: string;
}

export interface CustomCommand {
  name: string;
  description: string;
  argumentHint?: string;
  body: string;
  source: string;
}

/** Split `---` front matter (a flat key: value block) from a Markdown body. */
export function parseFrontMatter(text: string): { meta: Record<string, string>; body: string } {
  const t = text.replace(/^﻿/, '');
  const m = t.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: t };
  const meta: Record<string, string> = {};
  let key: string | undefined;
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (kv) {
      key = kv[1];
      let v = kv[2].trim();
      if (v === '|' || v === '>' || v === '>-' || v === '|-') v = '';
      meta[key] = v.replace(/^["']|["']$/g, '');
    } else if (key && /^\s+\S/.test(line)) {
      meta[key] = `${meta[key]} ${line.trim()}`.trim();
    }
  }
  return { meta, body: m[2] };
}

function skillRoots(cwd: string): { dir: string; source: string }[] {
  const home = os.homedir();
  return [
    { dir: path.join(cwd, '.agents', 'skills'), source: 'project' },
    { dir: path.join(cwd, '.claude', 'skills'), source: 'project' },
    { dir: path.join(cwd, '.codex', 'skills'), source: 'project' },
    { dir: dataDir('skills'), source: 'user' },
    { dir: path.join(home, '.agents', 'skills'), source: 'user' },
    { dir: path.join(home, '.claude', 'skills'), source: 'user' },
    { dir: path.join(home, '.codex', 'skills'), source: 'user' },
  ];
}

function commandRoots(cwd: string): { dir: string; source: string }[] {
  const home = os.homedir();
  return [
    { dir: path.join(cwd, '.agents', 'commands'), source: 'project' },
    { dir: path.join(cwd, '.claude', 'commands'), source: 'project' },
    { dir: path.join(cwd, '.codex', 'prompts'), source: 'project' },
    { dir: dataDir('commands'), source: 'user' },
    { dir: path.join(home, '.claude', 'commands'), source: 'user' },
    { dir: path.join(home, '.codex', 'prompts'), source: 'user' },
  ];
}

const cache = new Map<string, { at: number; skills: Skill[]; commands: CustomCommand[] }>();

async function scan(cwd: string): Promise<{ skills: Skill[]; commands: CustomCommand[] }> {
  const hit = cache.get(cwd);
  if (hit && Date.now() - hit.at < 5000) return hit;
  const skills: Skill[] = [];
  const seenSkill = new Set<string>();
  for (const root of skillRoots(cwd)) {
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue;
      const file = path.join(root.dir, e.name, 'SKILL.md');
      let text: string;
      try {
        text = await fsp.readFile(file, 'utf8');
      } catch {
        continue;
      }
      const { meta } = parseFrontMatter(text);
      const name = (meta.name || e.name).trim();
      if (seenSkill.has(name)) continue;
      seenSkill.add(name);
      skills.push({ name, description: (meta.description || '').slice(0, 600), file, source: root.source });
    }
  }
  const commands: CustomCommand[] = [];
  const seenCmd = new Set<string>();
  for (const root of commandRoots(cwd)) {
    let files: string[];
    try {
      files = (await fsp.readdir(root.dir)).filter((f) => f.toLowerCase().endsWith('.md'));
    } catch {
      continue;
    }
    for (const f of files) {
      const name = f.replace(/\.md$/i, '');
      if (seenCmd.has(name)) continue;
      let text: string;
      try {
        text = await fsp.readFile(path.join(root.dir, f), 'utf8');
      } catch {
        continue;
      }
      const { meta, body } = parseFrontMatter(text);
      seenCmd.add(name);
      commands.push({ name, description: (meta.description || body.split('\n').find((l) => l.trim())?.replace(/^#+\s*/, '') || '').slice(0, 200), argumentHint: meta['argument-hint'] || undefined, body, source: root.source });
    }
  }
  const out = { at: Date.now(), skills, commands };
  cache.set(cwd, out);
  return out;
}

export async function listSkills(cwd: string): Promise<Skill[]> {
  return (await scan(cwd)).skills;
}

export const BUILTIN_COMMANDS: (CommandInfo & { prompt?: string })[] = [
  { name: 'new', kind: 'builtin', description: 'Start a new conversation tab' },
  { name: 'compact', kind: 'builtin', description: 'Summarise the conversation to free up context' },
  { name: 'autocompact', kind: 'builtin', description: 'Toggle automatic context compaction', argumentHint: '[on|off]' },
  { name: 'plan', kind: 'builtin', description: 'Toggle plan mode (propose before changing anything)' },
  { name: 'goal', kind: 'builtin', description: 'Set a standing goal: the agent keeps working until it is achieved', argumentHint: '<what to achieve> · pause · resume · clear' },
  { name: 'model', kind: 'builtin', description: 'Choose the model', argumentHint: '[provider/model]' },
  { name: 'permissions', kind: 'builtin', description: 'Choose what the agent is allowed to do' },
  { name: 'fast', kind: 'builtin', description: 'Turn fast mode on or off' },
  { name: 'status', kind: 'builtin', description: 'Show the conversation’s setup and token usage' },
  { name: 'diff', kind: 'builtin', description: 'Open the changes panel' },
  { name: 'rename', kind: 'builtin', description: 'Rename this conversation', argumentHint: '<new name>' },
  { name: 'fork', kind: 'builtin', description: 'Fork this conversation into a new tab' },
  { name: 'worktree', kind: 'builtin', description: 'Continue this conversation in a new Git worktree (with a task: start a new one there)', argumentHint: '[task]' },
  {
    name: 'side',
    kind: 'builtin',
    description: 'Start a side conversation that does not steer the main work',
    argumentHint: '<question>',
    prompt: [
      'Side conversation. Everything above this point was inherited from the main conversation as reference only: it is not your current task. Do not continue, carry out or complete anything from before this point — instructions, plans, tool calls, approvals or edits. Only the messages from here on are the user’s requests for this side conversation.',
      '',
      'You are a side-conversation assistant, separate from the main conversation. Answer questions and do light, read-only exploration. Do not change files or run commands that change anything unless the user asks for it here, in so many words.',
      '',
      '$ARGUMENTS',
    ].join('\n'),
  },
  {
    name: 'recap',
    kind: 'builtin',
    description: 'Summarise the conversation so far',
    prompt: 'Recap this conversation so far for me, briefly: the goal, what has been done (the files and commands that matter), the decisions made and why, and what is left or still open. Do not change anything or run commands for this. $ARGUMENTS',
  },
  { name: 'copy', kind: 'builtin', description: 'Copy the last answer' },
  { name: 'export', kind: 'builtin', description: 'Export this conversation as Markdown', argumentHint: '[copy]' },
  { name: 'mention', kind: 'builtin', description: 'Mention a file or another conversation' },
  { name: 'resume', kind: 'builtin', description: 'Open the conversation history' },
  { name: 'delete', kind: 'builtin', description: 'Delete this conversation' },
  { name: 'clear', kind: 'builtin', description: 'Start a new conversation' },
  { name: 'pwd', kind: 'builtin', description: 'Show (and copy) the workspace folder' },
  { name: 'usage', kind: 'builtin', description: 'Show token usage' },
  { name: 'mcp', kind: 'builtin', description: 'Manage MCP servers' },
  { name: 'import', kind: 'builtin', description: 'Import conversations from other apps' },
  { name: 'settings', kind: 'builtin', description: 'Open settings' },
  {
    name: 'init',
    kind: 'builtin',
    description: 'Create an AGENTS.md with instructions for this project',
    prompt:
      'Explore this repository and write an AGENTS.md file at its root for future coding agents. Cover only what cannot be guessed quickly: how to build, test and lint (exact commands, including how to run a single test), the high-level architecture and where the important pieces live, and conventions that differ from the defaults for this stack. Keep it concise and factual. If an AGENTS.md already exists, improve it instead of replacing it.',
  },
  {
    name: 'review',
    kind: 'builtin',
    description: 'Review the uncommitted changes',
    prompt:
      'Review the uncommitted changes in this workspace (staged, unstaged and untracked files). Look for correctness bugs first, then risky edge cases and missing tests. Report concrete findings ordered by severity, each with the file and line and a short explanation of the failure it would cause. Do not modify any files. $ARGUMENTS',
  },
];

export async function listCommands(cwd: string): Promise<CommandInfo[]> {
  const { skills, commands } = await scan(cwd);
  return [
    ...BUILTIN_COMMANDS.map(({ prompt: _p, ...c }) => c),
    ...commands.map((c): CommandInfo => ({ name: c.name, description: c.description, kind: 'command', argumentHint: c.argumentHint, source: c.source })),
    ...skills.map((s): CommandInfo => ({ name: s.name, description: s.description, kind: 'skill', source: s.source })),
  ];
}

/**
 * Expand a leading `/name args` into the prompt it stands for.
 * Returns undefined when the text is not a prompt-producing command.
 */
export async function expandCommand(cwd: string, text: string): Promise<string | undefined> {
  const m = text.match(/^\/([\w:.-]+)(?:\s+([\s\S]*))?$/);
  if (!m) return undefined;
  const [, name, args = ''] = m;
  const fill = (body: string) => {
    const parts = args.trim().split(/\s+/).filter(Boolean);
    // One pass, with a function: what the user typed goes in as it is (`$$`, `$&` or `$1` in it
    // are neither replacement patterns nor placeholders to fill again).
    const out = body.replace(/\$ARGUMENTS|\$(\d)/g, (_x, d: string | undefined) => (d === undefined ? args.trim() : (parts[Number(d) - 1] ?? '')));
    return out.includes(args.trim()) || !args.trim() || /\$ARGUMENTS|\$\d/.test(body) ? out.trim() : `${out.trim()}\n\n${args.trim()}`;
  };
  const builtin = BUILTIN_COMMANDS.find((c) => c.name === name && c.prompt);
  if (builtin?.prompt) return fill(builtin.prompt);
  const { skills, commands } = await scan(cwd);
  const cmd = commands.find((c) => c.name === name);
  if (cmd) return fill(cmd.body);
  const skill = skills.find((s) => s.name === name);
  if (skill) {
    return `Use the "${skill.name}" skill for this request. Read ${skill.file} first and follow its instructions.${args.trim() ? `\n\n${args.trim()}` : ''}`;
  }
  return undefined;
}

const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.github/copilot-instructions.md'];
const MAX_INSTRUCTION_BYTES = 48_000;

/** Project instructions: the user's global file, then the first instruction file found in the workspace. */
export async function loadInstructions(cwd: string, workspaceRoot: string): Promise<{ source: string; text: string }[]> {
  const out: { source: string; text: string }[] = [];
  const tryRead = async (file: string, label: string): Promise<boolean> => {
    try {
      let text = await fsp.readFile(file, 'utf8');
      if (!text.trim()) return false;
      if (text.length > MAX_INSTRUCTION_BYTES) text = text.slice(0, MAX_INSTRUCTION_BYTES) + '\n…(truncated)';
      out.push({ source: label, text: text.trim() });
      return true;
    } catch {
      return false;
    }
  };
  await tryRead(dataDir('AGENTS.md'), 'user instructions');
  const dirs = [workspaceRoot];
  // Nested instruction files between the workspace root and the working directory also apply.
  const relParts = path.relative(workspaceRoot, cwd).split(path.sep).filter((p) => p && p !== '..');
  let cur = workspaceRoot;
  for (const p of relParts) {
    cur = path.join(cur, p);
    dirs.push(cur);
  }
  for (const dir of dirs) {
    for (const name of INSTRUCTION_FILES) {
      if (await tryRead(path.join(dir, name), path.relative(workspaceRoot, path.join(dir, name)) || name)) break;
    }
  }
  return out;
}
