import { Check, ChevronLeft, CircleHelp } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ApprovalDecision, ApprovalRequest, ToolItem } from '../../../shared/types.ts';
import { useT } from '../i18n/index.ts';
import { Button } from '../ui.tsx';
import { cx } from '../util.ts';

// The agent asking the user something (Claude Code's AskUserQuestion, Codex's
// request_user_input, a CLI's own question tool), shown as those apps do: one question at a
// time, its choices as numbered rows with what each means, a line for an answer of one's own,
// keys to answer with, and — once answered — the questions with what was said.

type Question = NonNullable<ApprovalRequest['questions']>[number];

/** "OAuth (Recommended)" → the label and whether the agent recommends it. */
function splitRecommended(label: string): { text: string; recommended: boolean } {
  const m = /^(.*?)\s*[(（](?:recommended|推荐|recommandé)[)）]\s*$/i.exec(label);
  return m ? { text: m[1], recommended: true } : { text: label, recommended: false };
}

/** Focus is in a field of the page (the composer, a search box): keys belong to it. */
function typingElsewhere(card: HTMLElement | null): boolean {
  const el = document.activeElement as HTMLElement | null;
  if (!el || el === document.body) return false;
  if (card?.contains(el) && el.tagName !== 'INPUT') return false;
  return el.isContentEditable || el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT';
}

export function QuestionCard({ questions, busy, decide }: { questions: Question[]; busy: string | null; decide: (decision: ApprovalDecision, extra?: { answers?: Record<string, string[]> }) => Promise<void> }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [step, setStep] = useState(0);
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [own, setOwn] = useState<Record<string, string>>({});
  const q = questions[Math.min(step, questions.length - 1)];
  const many = questions.length > 1;
  const last = step >= questions.length - 1;
  const answered = (x: Question) => (picked[x.id]?.length ?? 0) > 0 || !!(own[x.id] ?? '').trim();
  const ready = questions.every(answered);

  const answersOf = (p = picked, o = own): Record<string, string[]> => {
    const out: Record<string, string[]> = {};
    for (const x of questions) out[x.id] = [...(p[x.id] ?? []), ...((o[x.id] ?? '').trim() ? [o[x.id].trim()] : [])];
    return out;
  };
  const submit = (p = picked, o = own) => void decide('allow', { answers: answersOf(p, o) });
  const next = () => {
    if (!last) setStep((s) => s + 1);
    else if (ready) submit();
  };

  const choose = (label: string) => {
    const sel = picked[q.id] ?? [];
    const on = sel.includes(label);
    const nextSel = q.multiSelect ? (on ? sel.filter((x) => x !== label) : [...sel, label]) : on ? [] : [label];
    const p = { ...picked, [q.id]: nextSel };
    setPicked(p);
    // One choice answers a single-choice question: an answer of one's own gives way to it.
    const o = !q.multiSelect && nextSel.length ? { ...own, [q.id]: '' } : own;
    if (o !== own) setOwn(o);
    if (q.multiSelect || !nextSel.length) return;
    // As in Claude Code: a lone question is answered by the choice; otherwise go on to the next one.
    if (!many) submit(p, o);
    else if (!last) setTimeout(() => setStep((s) => Math.min(s + 1, questions.length - 1)), 160);
  };

  // As in Claude Code, a question takes the keyboard when it appears — unless the user is in
  // the middle of writing something (a draft in the composer, another field).
  useEffect(() => {
    const el = document.activeElement as HTMLElement | null;
    const idle = !el || el === document.body || (el.tagName === 'TEXTAREA' && !(el as HTMLTextAreaElement).value.trim());
    if (idle) ref.current?.focus({ preventScroll: true });
  }, []);

  // Keys: 1–9 choose, Enter goes on (or sends), ← → move between questions.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (busy || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      const card = ref.current;
      if (!card || !card.isConnected || typingElsewhere(card)) return;
      // A dialog is open over the conversation: its keys are not answers.
      if (document.querySelector('.modal-backdrop')) return;
      const inOwn = document.activeElement?.tagName === 'INPUT' && card.contains(document.activeElement);
      // Enter on a button presses that button (Skip, Back, a tab…) — except on a choice of this card,
      // where it goes on as in Claude Code.
      const el = document.activeElement;
      const onButton = el instanceof HTMLButtonElement && !(card.contains(el) && el.classList.contains('qc-opt'));
      if (!inOwn && /^[1-9]$/.test(e.key)) {
        const o = q.options?.[Number(e.key) - 1];
        if (o) {
          e.preventDefault();
          choose(o.label);
        } else if (Number(e.key) === (q.options?.length ?? 0) + 1) {
          e.preventDefault();
          card.querySelector<HTMLInputElement>('.qc-own input')?.focus();
        }
      } else if (e.key === 'Enter' && !onButton && answered(q)) {
        e.preventDefault();
        next();
      } else if (!inOwn && e.key === 'ArrowRight' && !last) setStep((s) => s + 1);
      else if (!inOwn && e.key === 'ArrowLeft' && step > 0) setStep((s) => s - 1);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const options = q.options ?? [];
  const sel = picked[q.id] ?? [];
  const ownText = own[q.id] ?? '';
  return (
    <div ref={ref} className="approval qc" role="group" tabIndex={-1} aria-label={t('question.title')}>
      <div className="qc-head">
        <CircleHelp size={14} strokeWidth={1.9} />
        <span className="qc-title">{t('question.title')}</span>
        {many ? <span className="qc-step tnum">{t('question.step', { n: step + 1, total: questions.length })}</span> : null}
      </div>
      {many ? (
        <div className="qc-tabs" role="tablist">
          {questions.map((x, i) => (
            <button key={x.id} type="button" role="tab" aria-selected={i === step} className={cx('qc-tab', i === step && 'on', answered(x) && 'done')} onClick={() => setStep(i)}>
              {answered(x) ? <Check size={11} strokeWidth={2.6} /> : <span className="qc-tab-n tnum">{i + 1}</span>}
              <span className="ellipsis">{x.header || t('question.nth', { n: i + 1 })}</span>
            </button>
          ))}
        </div>
      ) : q.header ? (
        <div className="question-header">{q.header}</div>
      ) : null}
      <div className="qc-body" key={q.id}>
        <div className="qc-question">{q.question}</div>
        {q.multiSelect ? <div className="qc-multi">{t('question.multi')}</div> : null}
        <div className="qc-options" role={q.multiSelect ? 'group' : 'radiogroup'}>
          {options.map((o, i) => {
            const on = sel.includes(o.label);
            const { text, recommended } = splitRecommended(o.label);
            return (
              <button key={o.label} type="button" role={q.multiSelect ? 'checkbox' : 'radio'} aria-checked={on} className={cx('qc-opt', on && 'on')} disabled={!!busy} onClick={() => choose(o.label)}>
                <span className="qc-key tnum">{i + 1}</span>
                <span className="qc-opt-main">
                  <span className="qc-opt-label">
                    {text}
                    {recommended ? <span className="qc-rec">{t('question.recommended')}</span> : null}
                  </span>
                  {o.description ? <span className="qc-opt-desc">{o.description}</span> : null}
                </span>
                <span className={cx('qc-mark', q.multiSelect ? 'box' : 'radio', on && 'on')} aria-hidden>
                  {on ? <Check size={11} strokeWidth={3} /> : null}
                </span>
              </button>
            );
          })}
          <label className={cx('qc-opt qc-own', ownText.trim() && 'on')}>
            <span className="qc-key tnum">{options.length + 1}</span>
            <input
              value={ownText}
              placeholder={t('approval.other')}
              disabled={!!busy}
              onChange={(e) => {
                const v = e.target.value;
                setOwn((s) => ({ ...s, [q.id]: v }));
                // An answer of one's own replaces the choice of a single-choice question.
                if (!q.multiSelect && v.trim() && sel.length) setPicked((s) => ({ ...s, [q.id]: [] }));
              }}
            />
          </label>
        </div>
      </div>
      <div className="qc-foot">
        <Button size="sm" variant="ghost" busy={busy === 'deny'} onClick={() => void decide('deny')}>
          {t('approval.skip')}
        </Button>
        <span className="qc-keys">{options.length ? t('question.keys', { n: options.length + 1 }) : null}</span>
        {many && step > 0 ? (
          <Button size="sm" onClick={() => setStep((s) => s - 1)}>
            <ChevronLeft size={14} strokeWidth={2} />
            {t('question.prev')}
          </Button>
        ) : null}
        {many && !last ? (
          <Button size="sm" variant="primary" disabled={!answered(q)} onClick={() => setStep((s) => s + 1)}>
            {t('question.next')}
          </Button>
        ) : (
          <Button size="sm" variant="primary" disabled={!ready} busy={busy === 'allow'} onClick={() => submit()}>
            {t('approval.submit')}
          </Button>
        )}
      </div>
    </div>
  );
}

/** What was asked and what the user said, once a question is answered (from the tool's output). */
export function QuestionSummary({ item }: { item: ToolItem }) {
  const t = useT();
  const qs = item.approval?.questions ?? [];
  const blocks = (item.output ?? '').split(/\n\n(?=[^\n→])/);
  const said = blocks.map((b) => {
    const at = b.lastIndexOf('\n→ ');
    return at < 0 ? { question: b, answer: '' } : { question: b.slice(0, at), answer: b.slice(at + 3) };
  });
  if (!said.length || !said.some((s) => s.answer)) return null;
  return (
    <div className="qc-summary">
      {said.map((s, i) => (
        <div key={i} className="qc-sum-row">
          <div className="qc-sum-q">
            {qs[i]?.header ? <span className="qc-sum-h">{qs[i].header}</span> : null}
            <span>{s.question}</span>
          </div>
          <div className={cx('qc-sum-a', (!s.answer || s.answer === '(no answer)') && 'none')}>{s.answer && s.answer !== '(no answer)' ? s.answer.replace(/\s*[(（](?:recommended|推荐|recommandé)[)）]/gi, '') : t('question.noAnswer')}</div>
        </div>
      ))}
    </div>
  );
}
