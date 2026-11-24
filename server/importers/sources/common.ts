// Helpers shared by the importers of harnesses with an OpenAI-like message log.

import type { ToolStatus } from '../../../shared/types.ts';
import { oneLine } from '../../util.ts';
import type { ConvBuilder } from '../builder.ts';
import { describeGeneric } from '../describe.ts';
import type { NImage, NTool } from '../types.ts';
import { imageFromDataUrl } from '../util.ts';

/** Register a tool call whose look comes from the generic vocabulary table. */
export function genericCall(b: ConvBuilder, cwd: string | undefined, c: { callId: string; name: string; args: Record<string, unknown>; ts?: number }): NTool {
  const d = describeGeneric(c.name, c.args, cwd);
  return b.call({ callId: c.callId, name: c.name, args: c.args, kind: d.kind, title: d.title, source: d.source, diffs: d.diffs, todos: d.todos, explanation: d.explanation, ts: c.ts });
}

const EXIT = /(?:exit(?:ed)?(?: with)? code|Exit code:?|exit status)\s*[:=]?\s*(-?\d+)/i;

/** Record a tool result (status from the error flag, exit code from the text of shell output). */
export function genericResult(b: ConvBuilder, callId: string, text: string, isError: boolean, ts?: number, extra: Partial<NTool> = {}): void {
  callId = b.resolveId(callId) ?? callId;
  const tool = b.calls.get(callId);
  let exitCode = extra.exitCode;
  if (exitCode === undefined && tool?.kind === 'shell') {
    const m = text.slice(-400).match(EXIT);
    if (m) exitCode = Number(m[1]);
    else if (!isError) exitCode = 0;
  }
  const status: ToolStatus = extra.status ?? (isError ? 'failed' : 'completed');
  const r: Partial<NTool> = { output: text, isError, status, ...extra };
  if (exitCode !== undefined) r.exitCode = exitCode;
  if (status === 'failed' && !r.error) r.error = oneLine(text, 300) || 'The tool failed.';
  b.result(callId, Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined)), ts);
}

/** Text and images of a content array (`text`, `image`, `image_url`, `input_image`, inline data). */
export function contentParts(c: unknown): { text: string; images: NImage[] } {
  if (typeof c === 'string') return { text: c, images: [] };
  const texts: string[] = [];
  const images: NImage[] = [];
  for (const p of Array.isArray(c) ? c : c && typeof c === 'object' ? [c] : []) {
    if (typeof p === 'string') {
      texts.push(p);
      continue;
    }
    if (!p || typeof p !== 'object') continue;
    const x = p as Record<string, any>;
    if ((x.type === 'text' || x.type === 'input_text' || x.type === 'output_text' || x.type === undefined) && typeof x.text === 'string' && !x.thought) texts.push(x.text);
    else if (x.type === 'image_url' || x.type === 'input_image') {
      const img = imageFromDataUrl(typeof x.image_url === 'string' ? x.image_url : x.image_url?.url);
      if (img) images.push(img);
    } else if (x.type === 'image') {
      if (typeof x.data === 'string') images.push({ mediaType: x.mimeType ?? x.mediaType ?? x.mime_type ?? 'image/png', data: x.data });
      else if (x.source?.type === 'base64' && typeof x.source.data === 'string') images.push({ mediaType: x.source.media_type ?? 'image/png', data: x.source.data });
      else if (typeof x.url === 'string') {
        const img = imageFromDataUrl(x.url);
        if (img) images.push(img);
      }
    } else if (x.inlineData && typeof x.inlineData.data === 'string') images.push({ mediaType: x.inlineData.mimeType ?? 'image/png', data: x.inlineData.data });
  }
  return { text: texts.join('\n'), images };
}

/** Turn-end status from a harness's outcome word. */
export function outcomeStatus(v: unknown): 'completed' | 'interrupted' | 'failed' {
  const s = String(v ?? '').toLowerCase();
  if (/abort|cancel|interrupt|stop_by_user|user_stop/.test(s)) return 'interrupted';
  if (/fail|error/.test(s)) return 'failed';
  return 'completed';
}

/** Minimal `key: value` reader for flat YAML files (Copilot's workspace.yaml). */
export function flatYaml(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (v && v !== '|' && v !== '>') out[m[1]] = v;
  }
  return out;
}
