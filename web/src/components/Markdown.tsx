import { Check, Copy } from 'lucide-react';
import { marked } from 'marked';
import type { Token, Tokens } from 'marked';
import { memo, useMemo } from 'react';
import type { ReactNode } from 'react';
import { isFileHref } from '../filepath.ts';
import { escapeHtml, highlight } from '../highlight.ts';
import { useT } from '../i18n/index.ts';
import { useCopy } from '../ui.tsx';
import { cx } from '../util.ts';
import { FileLink } from './FileRef.tsx';
import { MediaEmbed, mediaKind } from './Media.tsx';

// Markdown is rendered from marked's token tree straight to React elements — no HTML strings
// are injected (except highlighted code, which is escaped by the highlighter), so model
// output can never smuggle markup into the page.

const SAFE_URL = /^(https?:|mailto:|#)/i;

/** Inline code that looks like a file reference (`src/app.ts`, `server/main.ts:42`). */
const FILE_REF = /^(?!https?:)(?:\.{0,2}[\\/])?[\w@.\-]+(?:[\\/][\w@.\-]+)*\.[A-Za-z0-9]{1,10}(?::\d+(?:[-:]\d+)?)?$/;

function CodeBlock({ code, lang, growing }: { code: string; lang?: string; growing: boolean }) {
  const t = useT();
  const [copied, copy] = useCopy();
  // Highlight a growing fence once, when it is no longer the streaming tail.
  const html = useMemo(() => growing ? escapeHtml(code) : highlight(code, lang), [code, lang, growing]);
  const label = (lang ?? '').trim().split(/\s+/)[0];
  return (
    <div className="md-code">
      <div className="md-code-head">
        <span className="md-code-lang">{label || 'text'}</span>
        <button type="button" className={cx('md-code-copy', copied && 'copied')} title={copied ? undefined : t('md.copyCode')} aria-label={t('md.copyCode')} onClick={() => copy(code)}>
          <span className={cx('swap', copied && 'on')}>
            <Copy size={13} strokeWidth={1.8} />
            <Check size={13} strokeWidth={2.2} />
          </span>
          {/* "Copied" slides in beside the check, as GitHub's code blocks do. */}
          <span className="md-code-copied" aria-hidden>
            {t('common.copied')}
          </span>
        </button>
      </div>
      <pre>
        <code dangerouslySetInnerHTML={{ __html: html }} />
      </pre>
    </div>
  );
}

function inline(tokens: Token[] | undefined, keyPrefix = ''): ReactNode[] {
  const out: ReactNode[] = [];
  (tokens ?? []).forEach((tok, i) => {
    const key = `${keyPrefix}${i}`;
    switch (tok.type) {
      case 'text': {
        const t = tok as Tokens.Text;
        out.push(t.tokens?.length ? <span key={key}>{inline(t.tokens, `${key}.`)}</span> : decode(t.text));
        break;
      }
      case 'escape':
        out.push(decode((tok as Tokens.Escape).text));
        break;
      case 'strong':
        out.push(<strong key={key}>{inline((tok as Tokens.Strong).tokens, `${key}.`)}</strong>);
        break;
      case 'em':
        out.push(<em key={key}>{inline((tok as Tokens.Em).tokens, `${key}.`)}</em>);
        break;
      case 'del':
        out.push(<del key={key}>{inline((tok as Tokens.Del).tokens, `${key}.`)}</del>);
        break;
      case 'codespan': {
        // The code as written (marked leaves escaping to its renderer): `&lt;` stays `&lt;`.
        const text = (tok as Tokens.Codespan).text;
        if (FILE_REF.test(text) && text.length < 200) {
          out.push(
            <FileLink key={key} href={text} code>
              {text}
            </FileLink>,
          );
        } else out.push(<code key={key}>{text}</code>);
        break;
      }
      case 'br':
        out.push(<br key={key} />);
        break;
      case 'link': {
        const l = tok as Tokens.Link;
        const children = inline(l.tokens, `${key}.`);
        // A link to a sound or clip on the host plays in place.
        const media = mediaKind(l.href);
        if (media === 'audio' || media === 'video') {
          out.push(<MediaEmbed key={key} href={l.href} alt={l.text} kind={media} />);
          break;
        }
        // A file on the host (`[a.ts](src/a.ts:12)`, `[x](I:/…/x.md)`): opened here, as Claude Code does.
        if (isFileHref(l.href)) {
          out.push(
            <FileLink key={key} href={l.href}>
              {children}
            </FileLink>,
          );
          break;
        }
        if (SAFE_URL.test(l.href)) {
          out.push(
            <a
              key={key}
              href={l.href}
              target="_blank"
              rel="noreferrer noopener"
              title={l.title ?? undefined}
            >
              {children}
            </a>,
          );
        } else out.push(<span key={key}>{children}</span>);
        break;
      }
      case 'image': {
        const im = tok as Tokens.Image;
        // Files on the host (a song, a clip, a picture the agent made) are shown in place.
        const media = mediaKind(im.href);
        if (media) {
          out.push(<MediaEmbed key={key} href={im.href} alt={im.text} kind={media} />);
          break;
        }
        // Remote images are not loaded automatically (privacy); show them as links.
        out.push(
          SAFE_URL.test(im.href) ? (
            <a key={key} href={im.href} target="_blank" rel="noreferrer noopener">
              {im.text || im.href}
            </a>
          ) : (
            <span key={key}>{im.text || im.href}</span>
          ),
        );
        break;
      }
      case 'html':
        out.push(decode((tok as Tokens.HTML).text ?? (tok as Tokens.HTML).raw));
        break;
      case 'checkbox':
        // A task-list marker (loose lists): the list item draws its own box.
        break;
      default:
        out.push('raw' in tok ? (tok as { raw: string }).raw : '');
    }
  });
  return out;
}

function decode(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function block(tok: Token, key: string, growing: boolean): ReactNode {
  switch (tok.type) {
    case 'def': // Reference definitions are consumed by the inline lexer.
    case 'space':
    // A task-list marker (tight lists): the list item draws its own box.
    case 'checkbox':
      return null;
    case 'heading': {
      const h = tok as Tokens.Heading;
      const Tag = `h${Math.min(6, Math.max(1, h.depth))}` as 'h1';
      return <Tag key={key}>{inline(h.tokens)}</Tag>;
    }
    case 'paragraph':
      return <p key={key}>{inline((tok as Tokens.Paragraph).tokens)}</p>;
    case 'text': {
      const t = tok as Tokens.Text;
      return <p key={key}>{t.tokens ? inline(t.tokens) : decode(t.text)}</p>;
    }
    case 'code': {
      const c = tok as Tokens.Code;
      return <CodeBlock key={key} code={c.text} lang={c.lang} growing={growing} />;
    }
    case 'blockquote':
      return <blockquote key={key}>{(tok as Tokens.Blockquote).tokens.map((x, i) => block(x, `${key}.${i}`, growing))}</blockquote>;
    case 'hr':
      return <hr key={key} />;
    case 'list': {
      const l = tok as Tokens.List;
      const Tag = l.ordered ? 'ol' : 'ul';
      return (
        <Tag key={key} start={l.ordered && typeof l.start === 'number' && l.start !== 1 ? l.start : undefined}>
          {l.items.map((it, i) => {
            const tight = !l.loose;
            return (
              <li key={i} className={it.task ? 'md-task' : undefined}>
                {it.task ? <input type="checkbox" checked={!!it.checked} readOnly tabIndex={-1} /> : null}
                {it.tokens.map((x, j) =>
                  // In tight lists marked wraps item text in `text` tokens; render them inline.
                  tight && x.type === 'text' ? <span key={j}>{(x as Tokens.Text).tokens ? inline((x as Tokens.Text).tokens) : decode((x as Tokens.Text).text)}</span> : block(x, `${key}.${i}.${j}`, growing),
                )}
              </li>
            );
          })}
        </Tag>
      );
    }
    case 'table': {
      const tb = tok as Tokens.Table;
      return (
        <div key={key} className="md-table">
          <table>
            <thead>
              <tr>
                {tb.header.map((c, i) => (
                  <th key={i} style={{ textAlign: c.align ?? undefined }}>
                    {inline(c.tokens)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {tb.rows.map((r, i) => (
                <tr key={i}>
                  {r.map((c, j) => (
                    <td key={j} style={{ textAlign: c.align ?? undefined }}>
                      {inline(c.tokens)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    case 'html':
      // Raw HTML is shown as text, never interpreted.
      return (
        <p key={key} className="md-html">
          {(tok as Tokens.HTML).raw.trim()}
        </p>
      );
    default:
      return 'raw' in tok ? <p key={key}>{(tok as { raw: string }).raw}</p> : null;
  }
}

/** One top-level block; memoised on its source text so streaming only re-renders the tail. */
const Block = memo(
  function Block({ tok, growing }: { tok: Token; refs: string; growing: boolean }) {
    return <>{block(tok, 'b', growing)}</>;
  },
  (a, b) => a.refs === b.refs && a.growing === b.growing && a.tok.raw === b.tok.raw && a.tok.type === b.tok.type,
);

export const Markdown = memo(function Markdown({ text, className, streaming }: { text: string; className?: string; streaming?: boolean }) {
  const tokens = useMemo(() => {
    try {
      return marked.lexer(text, { gfm: true, breaks: false });
    } catch {
      return [{ type: 'paragraph', raw: text, text, tokens: [{ type: 'text', raw: text, text }] } as Token];
    }
  }, [text]);
  // A later definition can change an earlier link without changing the block's raw text.
  const refs = 'links' in tokens ? JSON.stringify(tokens.links) : '';
  return (
    <div className={cx('md', streaming && 'md-streaming', className)}>
      {tokens.map((tok, i) => (
        <Block key={i} tok={tok} refs={refs} growing={!!streaming && i === tokens.length - 1} />
      ))}
    </div>
  );
});
