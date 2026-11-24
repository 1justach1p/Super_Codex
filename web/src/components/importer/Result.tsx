// Summary shown once an import run (or a file import) is over.
import { ArrowRight, ChevronRight, CircleCheck, CircleSlash, CircleX, FileText, RotateCcw, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import type { CSSProperties } from 'react';
import { useT } from '../../i18n/index.ts';
import { useStore } from '../../store.ts';
import { Button, Collapse } from '../../ui.tsx';
import { cx } from '../../util.ts';
import { WorkspaceChip, plural } from '../views/common.tsx';
import type { RunResult } from './hooks.ts';
import { keyOf } from './shared.tsx';

export function ResultView({ result, onOpen, onRetry, opening }: { result: RunResult; onOpen: (sessionId: string) => void; onRetry?: () => void; opening: string | null }) {
  const t = useT();
  const workspaces = useStore((s) => s.workspaces);
  const { imported, skipped, failed, notStarted, interrupted } = result;
  const title = (x: { source: string; id: string }) => result.titles.get(keyOf(x)) ?? x.id;
  const tone = imported.length ? (failed.length || notStarted.length || interrupted.length ? 'warn' : 'ok') : failed.length || result.error ? 'bad' : 'warn';
  const I = tone === 'ok' ? CircleCheck : tone === 'bad' ? CircleX : TriangleAlert;
  const heading = result.stopped ? t('imp.result.stopped') : imported.length ? t('imp.result.done') : t('imp.result.nothing');
  const retryable = failed.filter((f) => f.source).length;

  return (
    <div className="imp-result" role="status" aria-live="polite">
      <div className="imp-result-head">
        <span className={cx('imp-result-icon', tone)}>
          <I size={26} strokeWidth={1.6} />
        </span>
        <div className="grow">
          <h2 className="imp-result-title">{heading}</h2>
          {result.file ? (
            <div className="imp-result-file">
              <FileText size={12} strokeWidth={1.9} />
              <span className="ellipsis">{t('imp.result.fromFile', { name: result.file })}</span>
            </div>
          ) : null}
          <div className="imp-result-stats">
            {imported.length ? <span className="imp-stat ok">{plural('imp.result.imported', imported.length)}</span> : null}
            {skipped.length ? <span className="imp-stat">{plural('imp.result.skipped', skipped.length)}</span> : null}
            {failed.length ? <span className="imp-stat bad">{plural('imp.result.failed', failed.length)}</span> : null}
            {interrupted.length ? <span className="imp-stat">{plural('imp.result.interrupted', interrupted.length)}</span> : null}
            {notStarted.length ? <span className="imp-stat">{plural('imp.result.notStarted', notStarted.length)}</span> : null}
          </div>
        </div>
      </div>
      {result.error ? (
        <div className="imp-result-error" role="alert">
          <TriangleAlert size={14} strokeWidth={1.9} />
          <span>{result.error}</span>
        </div>
      ) : null}

      <div className="imp-result-lists">
        {failed.length ? (
          <Section kind="bad" label={plural('imp.result.failed', failed.length)} index={0} action={retryable && onRetry ? <Button size="sm" icon={RotateCcw} onClick={onRetry}>{plural('imp.result.retry', retryable)}</Button> : null}>
            {failed.map((f) => (
              <li key={keyOf(f)} className="imp-ri">
                <CircleX className="imp-ri-icon bad" size={14} strokeWidth={1.9} />
                <span className="imp-ri-main">
                  <span className="imp-ri-title ellipsis">{title(f)}</span>
                  <span className="imp-ri-reason">{f.error}</span>
                </span>
              </li>
            ))}
          </Section>
        ) : null}
        {interrupted.length ? (
          <Section kind="muted" label={plural('imp.result.interrupted', interrupted.length)} index={0}>
            {interrupted.map((x) => (
              <li key={keyOf(x)} className="imp-ri">
                <TriangleAlert className="imp-ri-icon" size={14} strokeWidth={1.9} />
                <span className="imp-ri-main">
                  <span className="imp-ri-title ellipsis">{title(x)}</span>
                  <span className="imp-ri-reason">{t('imp.result.interruptedReason')}</span>
                </span>
              </li>
            ))}
          </Section>
        ) : null}
        {imported.length ? (
          <Section kind="ok" label={plural('imp.result.imported', imported.length)} index={1} start={!failed.length}>
            {imported.map((x) => (
              <li key={`${keyOf(x)}|${x.sessionId}`} className="imp-ri">
                <CircleCheck className="imp-ri-icon ok" size={14} strokeWidth={1.9} />
                <span className="imp-ri-main">
                  <span className="imp-ri-title ellipsis">{x.title || title(x)}</span>
                  {/* A new workspace reaches the store through the event stream; until then say nothing. */}
                  {workspaces.some((w) => w.id === x.workspaceId) ? <WorkspaceChip ws={workspaces.find((w) => w.id === x.workspaceId)} className="imp-ri-ws" /> : null}
                </span>
                <Button size="sm" variant="ghost" busy={opening === x.sessionId} onClick={() => onOpen(x.sessionId)} className="imp-ri-open">
                  {t('imp.result.open')}
                  <ArrowRight size={12} strokeWidth={2.2} />
                </Button>
              </li>
            ))}
          </Section>
        ) : null}
        {skipped.length ? (
          <Section kind="muted" label={plural('imp.result.skipped', skipped.length)} index={2} start={!failed.length && !imported.length}>
            {skipped.map((x) => (
              <li key={keyOf(x)} className="imp-ri">
                <CircleSlash className="imp-ri-icon" size={14} strokeWidth={1.9} />
                <span className="imp-ri-main">
                  <span className="imp-ri-title ellipsis">{title(x)}</span>
                  <span className="imp-ri-reason">{t(`imp.reason.${x.reason}`)}</span>
                </span>
                {x.sessionId ? (
                  <Button size="sm" variant="ghost" busy={opening === x.sessionId} onClick={() => onOpen(x.sessionId!)} className="imp-ri-open">
                    {t('imp.result.open')}
                    <ArrowRight size={12} strokeWidth={2.2} />
                  </Button>
                ) : null}
              </li>
            ))}
          </Section>
        ) : null}
        {!result.file && (failed.length || notStarted.length) ? <p className="imp-result-note">{t('imp.result.reselected')}</p> : null}
      </div>
    </div>
  );
}

/** A result group: open at first when it is the most important one, collapsible otherwise. */
function Section({ kind, label, children, action, index, start = true }: { kind: 'ok' | 'bad' | 'muted'; label: string; children: React.ReactNode; action?: React.ReactNode; index: number; start?: boolean }) {
  const [open, setOpen] = useState(start || kind === 'bad');
  return (
    <section className={cx('imp-rs', kind, open && 'open')} style={{ '--i': index } as CSSProperties}>
      <div className="imp-rs-head">
        <button type="button" className="imp-rs-toggle" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
          <ChevronRight className="imp-rs-chev" size={13} strokeWidth={2.2} />
          <span>{label}</span>
        </button>
        {action}
      </div>
      <Collapse open={open}>
        <ul className="imp-rs-list">{children}</ul>
      </Collapse>
    </section>
  );
}
