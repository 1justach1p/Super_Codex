import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// The interface promises full Simplified Chinese and French besides English. These tests read
// every string catalogue of the web UI (web/src/i18n) and the code that uses them, so that a
// user who picks 中文 or Français never meets a missing, broken or English-only string.

type Dict = Record<string, string>;
interface Catalogue {
  file: string;
  en: Dict;
  'zh-CN': Dict;
  fr: Dict;
}

const I18N = new URL('../web/src/i18n/', import.meta.url);
const SRC = fileURLToPath(new URL('../web/src/', import.meta.url));
const INDEX = new URL('index.ts', I18N).href;
const SHIM = `${INDEX}?catalogue=`;
const KEY = Symbol.for('super-codex.i18n.catalogues');
const registered: Catalogue[] = [];
(globalThis as unknown as Record<symbol, Catalogue[]>)[KEY] = registered;

// Each catalogue registers its strings through `defineStrings` of index.ts. The catalogues are
// loaded as they are; only their view of index.ts is wrapped, so the test sees which strings
// each file registers while the real registration still runs.
registerHooks({
  resolve(specifier, context, next) {
    const r = next(specifier, context);
    if (r.url === INDEX && context.parentURL && !context.parentURL.startsWith(INDEX)) {
      const file = path.basename(fileURLToPath(context.parentURL.split('?')[0]));
      return { ...r, url: SHIM + encodeURIComponent(file), shortCircuit: true };
    }
    return r;
  },
  load(url, context, next) {
    if (!url.startsWith(SHIM)) return next(url, context);
    const file = JSON.stringify(decodeURIComponent(url.slice(SHIM.length)));
    const source = [
      `import { defineStrings as register } from ${JSON.stringify(INDEX)};`,
      `export * from ${JSON.stringify(INDEX)};`,
      'export function defineStrings(en, others) {',
      `  globalThis[Symbol.for('super-codex.i18n.catalogues')].push({ file: ${file}, en, 'zh-CN': others['zh-CN'], fr: others.fr });`,
      '  register(en, others);',
      '}',
    ].join('\n');
    return { format: 'module', source, shortCircuit: true };
  },
});

const catalogueFiles = fs
  .readdirSync(I18N)
  .filter((f) => f.endsWith('.ts') && f !== 'index.ts')
  .sort();
// A query string gives fresh module instances even if another test loaded a catalogue already.
for (const f of catalogueFiles) await import(`${new URL(f, I18N).href}?i18n-test`);

const LANGS = ['zh-CN', 'fr'] as const;
const english = new Map<string, string>();
for (const c of registered) for (const [k, v] of Object.entries(c.en)) english.set(k, v);

/** `{name}` placeholders that `t()` fills in; `${NAME}` is literal text (an environment reference). */
function placeholders(s: string): string[] {
  return [...new Set([...s.matchAll(/(?<!\$)\{(\w+)\}/g)].map((m) => m[1]))].sort();
}

test('every catalogue file is checked', () => {
  // A new catalogue must register its strings, or none of the checks below would cover it.
  assert.ok(catalogueFiles.length >= 7, `catalogues found: ${catalogueFiles.join(', ')}`);
  assert.deepEqual([...new Set(registered.map((c) => c.file))].sort(), catalogueFiles, 'each catalogue file registers its strings');
  assert.ok(english.size > 1000, `only ${english.size} English strings were registered`);
});

test('every English string exists in Chinese and in French, with nothing left over', () => {
  // A missing key shows English inside the Chinese or French interface; an extra one is a
  // translation that no screen will ever show (usually a typo in its key).
  const problems: string[] = [];
  for (const c of registered) {
    const keys = Object.keys(c.en);
    for (const lang of LANGS) {
      const theirs = Object.keys(c[lang]);
      for (const k of keys) if (!Object.hasOwn(c[lang], k)) problems.push(`${c.file}: ${lang} is missing ${k}`);
      for (const k of theirs) if (!Object.hasOwn(c.en, k)) problems.push(`${c.file}: ${lang} has ${k}, which English does not define`);
    }
  }
  assert.deepEqual(problems, []);
});

test('no key is defined by two catalogues', () => {
  // The catalogue loaded last would silently replace the other one's string.
  const owner = new Map<string, string>();
  const problems: string[] = [];
  for (const c of registered)
    for (const k of Object.keys(c.en)) {
      const first = owner.get(k);
      if (first) problems.push(`${k}: ${first} and ${c.file}`);
      else owner.set(k, c.file);
    }
  assert.deepEqual(problems, []);
});

test('no string is empty', () => {
  // An empty value shows a blank button, label or message.
  const problems: string[] = [];
  for (const c of registered)
    for (const lang of ['en', ...LANGS] as const)
      for (const [k, v] of Object.entries(c[lang])) if (typeof v !== 'string' || !v.trim()) problems.push(`${c.file}: ${lang} ${k}`);
  assert.deepEqual(problems, []);
});

test('the three languages use the same placeholders', () => {
  // A placeholder missing in a translation drops the name, number or path it stands for; an
  // unknown one is shown to the user as raw `{text}`.
  const problems: string[] = [];
  for (const c of registered)
    for (const [k, en] of Object.entries(c.en)) {
      const want = placeholders(en).join(', ');
      for (const lang of LANGS) {
        const got = placeholders(c[lang][k] ?? '').join(', ');
        if (got !== want) problems.push(`${c.file}: ${k} has {${want}} in English but {${got}} in ${lang}`);
      }
    }
  assert.deepEqual(problems, []);
});

/** French text with the parts that follow other rules taken out: code, URLs, paths, times, headers. */
function frenchProse(s: string): string {
  return s
    .replace(/`[^`]*`/g, ' ') // inline code
    .replace(/\$\{[^}]*\}/g, ' ') // ${VAR} environment references
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S*/gi, ' ') // URLs: https://…, ccswitch://…
    .replace(/\b[A-Za-z]:\\\S*/g, ' ') // Windows paths: C:\…
    .replace(/\S*\/\S*/g, ' ') // other paths and API routes: models/*:generateContent
    .replace(/\d:\d/g, ' ') // times and ports: 09:30, 127.0.0.1:7890
    .replace(/\b(?:Authorization|Content-Type|User-Agent|[A-Za-z]+-[A-Za-z-]+|[A-Z][A-Z0-9_]+): (?=\S)/g, ' '); // `Header: value`, `ENV_NAME: value`
}

test('French punctuation follows French typography', () => {
  // « : ; ? ! » take a no-break space before them and « » one inside, so they never wrap onto
  // a line of their own; apostrophes are typographic (’).
  const problems: string[] = [];
  for (const c of registered)
    for (const [k, v] of Object.entries(c.fr)) {
      const s = frenchProse(v);
      for (const m of s.matchAll(/[?!:;]/g)) {
        const before = s[m.index - 1];
        if (m.index === 0 || before === '\u00a0' || before === '\u202f' || before === '?' || before === '!') continue;
        problems.push(`${c.file}: ${k} needs a no-break space before “${m[0]}”${/\p{L}/u.test(before) ? '' : ' (a plain space can wrap)'}: ${v}`);
      }
      if (/«(?![\u00a0\u202f])|(?<![\u00a0\u202f])»/.test(s)) problems.push(`${c.file}: ${k} needs no-break spaces inside « »: ${v}`);
      if (/\p{L}'\p{L}/u.test(s)) problems.push(`${c.file}: ${k} uses a straight apostrophe instead of ’: ${v}`);
    }
  assert.deepEqual(problems, []);
});

test('Chinese text uses full-width punctuation', () => {
  // A half-width comma, colon or bracket next to Chinese characters looks like a typo to a
  // Chinese reader.
  const problems: string[] = [];
  for (const c of registered)
    for (const [k, v] of Object.entries(c['zh-CN'])) {
      const m = /[\u4e00-\u9fff][,;:?!()]|[,;:?!()][\u4e00-\u9fff]/.exec(v);
      if (m) problems.push(`${c.file}: ${k} has “${m[0]}”: ${v}`);
    }
  assert.deepEqual(problems, []);
});

// ───────────── keys written in the code ─────────────

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sourceFiles(p) : /\.tsx?$/.test(e.name) ? [p] : [];
  });
}

/** End of the string or template literal that starts at `i` (the index of its quote). */
function skipLiteral(src: string, i: number): number {
  const q = src[i];
  let j = i + 1;
  while (j < src.length && src[j] !== q) {
    if (src[j] === '\\') j += 2;
    else if (q === '`' && src[j] === '$' && src[j + 1] === '{') j = skipExpression(src, j + 2, '}') + 1;
    else j++;
  }
  return j;
}

/** Index of the `stop` character that ends the expression starting at `i`, at nesting depth 0. */
function skipExpression(src: string, i: number, ...stop: string[]): number {
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    const ch = src[j];
    if (ch === "'" || ch === '"' || ch === '`') j = skipLiteral(src, j);
    else if (depth === 0 && stop.includes(ch)) return j;
    else if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
  }
  return src.length;
}

const NAMESPACES = new Set([...english.keys()].map((k) => k.split('.')[0]));
const looksLikeKey = (s: string) => /^[\w-]+(\.[\w!•-]+)+$/.test(s) && NAMESPACES.has(s.split('.')[0]);

test('every key written in the code exists in English', () => {
  // A key that no catalogue defines is shown to the user as the raw key, in every language.
  const problems: string[] = [];
  let checked = 0;
  for (const file of sourceFiles(SRC)) {
    const src = fs.readFileSync(file, 'utf8');
    const where = (i: number) => `${path.relative(SRC, file).replace(/\\/g, '/')}:${src.slice(0, i).split('\n').length}`;
    for (const call of src.matchAll(/(?<![\w$.])(?:t|tr|translate)\(\s*/g)) {
      const start = call.index + call[0].length;
      const end = skipExpression(src, start, ',', ')');
      const arg = src.slice(start, end).trim();
      if (/^`[^`]*`$/.test(arg)) {
        // `kind.${x}`: some key must have that shape (dynamic parts stand for one segment).
        const body = arg.slice(1, -1);
        if (body.startsWith('${') || !body.includes('.')) continue;
        if (!body.includes('${')) {
          checked++;
          if (!english.has(body)) problems.push(`${where(start)} ${body}`);
          continue;
        }
        const parts: string[] = [];
        for (let j = 0, k = 0; j <= body.length; j++) {
          if (j === body.length || (body[j] === '$' && body[j + 1] === '{')) {
            parts.push(body.slice(k, j).replace(/[.*+?^$()|[\]\\{}]/g, '\\$&'));
            if (j < body.length) k = (j = skipExpression(body, j + 2, '}')) + 1;
          }
        }
        const shape = new RegExp(`^${parts.join('[\\w!•-]+')}$`);
        checked++;
        if (![...english.keys()].some((k) => shape.test(k))) problems.push(`${where(start)} \`${body}\` matches no key`);
        continue;
      }
      // Plain keys, and the keys of a choice such as t(open ? 'files.collapse' : 'files.expand').
      for (const lit of arg.matchAll(/'([^'\\\n]*)'|"([^"\\\n]*)"/g)) {
        const key = lit[1] ?? lit[2];
        if (!looksLikeKey(key)) continue;
        checked++;
        if (!english.has(key)) problems.push(`${where(start)} ${key}`);
      }
    }
  }
  assert.ok(checked > 800, `only ${checked} keys were found in the code`);
  assert.deepEqual(problems, []);
});

test('the words the reference pictures show are the words shown', () => {
  // The interface is made after five screenshots of a Chinese interface, down to the wording:
  // a few labels in them are English or oddly spaced, and that is how they must stay. A tidy-up
  // of the translations once turned 计划 into 计划任务 and "wk" into 本周.
  const zh = new Map<string, string>();
  for (const c of registered) for (const [k, v] of Object.entries(c['zh-CN'])) zh.set(k, v);
  const shown: Record<string, string> = {
    'nav.newWorkspace': '新建工作区',
    'nav.history': '历史',
    'nav.search': '搜索',
    'nav.plans': '计划',
    'nav.workspaces': 'Workspaces',
    'nav.usageUnit': 'wk',
    'kind.coding': 'Coding',
    'composer.placeholder': '给 Agent 发消息，标记 @files，或使用 /commands 和 /skills',
    'composer.placeholderMobile': '发消息，@files，/commands',
    'group.cmd.many': '运行了 {n} 个命令',
    'group.other.one': '使用了 {n} 个其他工具',
    'group.and': ' 并 ',
    'turn.worked': '工作了 {d}',
    'pill.failed': '{n} 个失败',
    'pill.running': '{n} 个运行中',
    'panel.files': '文件',
    'panel.changes': '更改',
  };
  for (const [key, text] of Object.entries(shown)) assert.equal(zh.get(key), text, key);
});
