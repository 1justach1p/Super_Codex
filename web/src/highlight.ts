import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import csharp from 'highlight.js/lib/languages/csharp';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import go from 'highlight.js/lib/languages/go';
import ini from 'highlight.js/lib/languages/ini';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import kotlin from 'highlight.js/lib/languages/kotlin';
import lua from 'highlight.js/lib/languages/lua';
import makefile from 'highlight.js/lib/languages/makefile';
import markdown from 'highlight.js/lib/languages/markdown';
import php from 'highlight.js/lib/languages/php';
import powershell from 'highlight.js/lib/languages/powershell';
import python from 'highlight.js/lib/languages/python';
import ruby from 'highlight.js/lib/languages/ruby';
import rust from 'highlight.js/lib/languages/rust';
import scss from 'highlight.js/lib/languages/scss';
import sql from 'highlight.js/lib/languages/sql';
import swift from 'highlight.js/lib/languages/swift';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

const langs: Record<string, Parameters<typeof hljs.registerLanguage>[1]> = {
  bash, c, cpp, csharp, css, diff, dockerfile, go, ini, java, javascript, json, kotlin, lua, makefile, markdown, php, powershell, python, ruby, rust, scss, sql, swift, typescript, xml, yaml,
};
for (const [name, def] of Object.entries(langs)) hljs.registerLanguage(name, def);

const ALIASES: Record<string, string> = {
  sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash', ps1: 'powershell', pwsh: 'powershell', js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  ts: 'typescript', tsx: 'typescript', py: 'python', rb: 'ruby', rs: 'rust', golang: 'go', cs: 'csharp', 'c++': 'cpp', h: 'c', hpp: 'cpp', html: 'xml', svg: 'xml', vue: 'xml',
  yml: 'yaml', toml: 'ini', md: 'markdown', patch: 'diff', kt: 'kotlin', jsonc: 'json', json5: 'json', docker: 'dockerfile', make: 'makefile', tf: 'ini', env: 'ini', dotenv: 'ini',
};

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Normalise a fence label or file extension to a registered language, or '' when unknown. */
export function resolveLang(lang: string | undefined | null): string {
  const l = (lang ?? '').trim().split(/\s+/, 1)[0].toLowerCase();
  if (!l) return '';
  const name = ALIASES[l] ?? l;
  return hljs.getLanguage(name) ? name : '';
}

/**
 * Highlight source code to HTML (escaped; safe to inject). Very large inputs are returned
 * escaped but unhighlighted so the UI stays responsive.
 */
export function highlight(code: string, lang?: string | null): string {
  const name = resolveLang(lang);
  if (!name || code.length > 120_000) return escapeHtml(code);
  try {
    return hljs.highlight(code, { language: name, ignoreIllegals: true }).value;
  } catch {
    return escapeHtml(code);
  }
}

/** Highlight line by line, keeping multi-line constructs (strings, comments) coloured correctly. */
export function highlightLines(code: string, lang?: string | null): string[] {
  const html = highlight(code, lang);
  const out: string[] = [];
  const open: string[] = [];
  for (const line of html.split('\n')) {
    let cur = open.join('') + line;
    // Track spans left open at the end of this line so the next line can reopen them.
    const tags = line.match(/<span[^>]*>|<\/span>/g) ?? [];
    for (const tag of tags) {
      if (tag === '</span>') open.pop();
      else open.push(tag);
    }
    cur += '</span>'.repeat(open.length);
    out.push(cur);
  }
  return out;
}
