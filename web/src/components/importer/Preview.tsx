// Right pane (a drill-in page on phones): what a conversation looks like before importing it.
import { ArrowLeft, ArrowRight, Folder, Inbox, MessageSquare, RefreshCw, ShieldCheck, TriangleAlert } from 'lucide-react';
import { useLayoutEffect, useRef } from 'react';
import type { ExternalSession, ImportSource } from '../../../../shared/import-types.ts';
import { useT } from '../../i18n/index.ts';
import { Button, EmptyState } from '../../ui.tsx';
import { cx } from '../../util.ts';
import { absolute, plural, relative, shortDateTime } from '../views/common.tsx';
import { useTranscript } from './hooks.ts';
import { ReadTranscript } from './ReadTranscript.tsx';
import { CheckMark, ModelChip, SourceGlyph, folderName, num, titleOf } from './shared.tsx';

export function PreviewPane(props: {
  session: ExternalSession | null;
  source?: ImportSource;
  checked: boolean;
  imported?: string;
  onToggle: () => void;
  onOpen: (sessionId: string) => void;
  /** Drill-in layout: a back button replaces the placeholder. */
  onBack?: () => void;
  leaving?: boolean;
  disabled?: boolean;
}) {
  const t = useT();
  const s = props.session;
  const tr = useTranscript(s);
  const scroller = useRef<HTMLDivElement>(null);

  // Each conversation starts at its top.
  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [s?.source, s?.id]);

  if (!s)
    return (
      <section className="imp-preview placeholder" aria-label={t('imp.preview.hint')}>
        <div className="imp-intro">
          <span className="imp-intro-icon">
            <ShieldCheck size={22} strokeWidth={1.5} />
          </span>
          <p className="imp-intro-text">{t('imp.intro')}</p>
          <p className="imp-intro-hint">{t('imp.preview.hint')}</p>
          <div className="imp-keys" aria-hidden="true">
            <span>
              <kbd className="kbd">↑</kbd>
              <kbd className="kbd">↓</kbd> {t('imp.keys.move')}
            </span>
            <span>
              <kbd className="kbd">{t('imp.kbd.space')}</kbd> {t('imp.keys.select')}
            </span>
            <span>
              <kbd className="kbd">{t('imp.kbd.enter')}</kbd> {t('imp.keys.preview')}
            </span>
            <span>
              <kbd className="kbd">{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'}</kbd>
              <kbd className="kbd">A</kbd> {t('imp.keys.all')}
            </span>
          </div>
        </div>
      </section>
    );

  const data = tr.status === 'ready' ? tr.data : undefined;
  const items = data?.items ?? [];
  return (
    <section className={cx('imp-preview', props.onBack && 'drill', props.leaving && 'leaving')} aria-label={titleOf(s)}>
      <header className="imp-pv-head">
        {props.onBack ? (
          <button type="button" className="imp-pv-back" onClick={props.onBack}>
            <ArrowLeft size={16} strokeWidth={2} />
            <span>{t('imp.preview.back')}</span>
          </button>
        ) : null}
        <div className="imp-pv-titlerow">
          <h2 className="imp-pv-title" title={titleOf(s)}>
            {titleOf(s)}
          </h2>
          {props.imported ? (
            <Button size="sm" onClick={() => props.onOpen(props.imported!)} title={t('imp.row.openTitle')} className="imp-pv-open" disabled={props.disabled}>
              {t('imp.row.open')}
              <ArrowRight size={13} strokeWidth={2.2} />
            </Button>
          ) : null}
          <button type="button" role="checkbox" aria-checked={props.checked} className={cx('imp-pv-select', props.checked && 'on')} onClick={props.onToggle} disabled={props.disabled}>
            <CheckMark checked={props.checked} />
            <span>{props.checked ? t('imp.preview.selected') : t('imp.preview.select')}</span>
          </button>
        </div>
        <div className="imp-pv-meta">
          {props.source ? (
            <span className="imp-pv-src">
              <SourceGlyph source={props.source} size={12} />
              {props.source.label}
            </span>
          ) : null}
          {s.cwd ? (
            <span className="imp-folder" title={s.cwd}>
              <Folder size={11} strokeWidth={2} />
              <span className="ellipsis">{folderName(s.cwd)}</span>
            </span>
          ) : null}
          {s.model ? <ModelChip model={s.model} /> : null}
          {typeof s.messages === 'number' ? (
            <span className="imp-meta-n tnum">
              <MessageSquare size={11} strokeWidth={2} />
              {plural('imp.row.messages', s.messages)}
            </span>
          ) : null}
        </div>
        <div className="imp-pv-dates tnum">
          {s.createdAt ? <span title={absolute(s.createdAt)}>{t('imp.preview.created', { when: shortDateTime(s.createdAt) })}</span> : null}
          <span title={absolute(s.updatedAt)}>{t('imp.preview.updated', { when: relative(s.updatedAt, Date.now(), 'past') })}</span>
        </div>
      </header>
      <div className="imp-pv-scroll" ref={scroller}>
        {tr.status === 'loading' ? (
          <PreviewSkeleton />
        ) : tr.status === 'error' ? (
          <EmptyState icon={TriangleAlert} title={t('imp.preview.error')} text={tr.error}>
            <Button size="sm" icon={RefreshCw} onClick={tr.retry}>
              {t('imp.retry')}
            </Button>
          </EmptyState>
        ) : data ? (
          <div className="imp-pv-body" key={`${s.source}|${s.id}`}>
            {data.truncated ? (
              <div className="imp-pv-trunc">
                <Inbox size={13} strokeWidth={1.8} />
                <span>{t('imp.preview.truncated', { n: num(items.length), total: num(data.totalItems) })}</span>
              </div>
            ) : null}
            {data.truncated && s.preview ? (
              <div className="imp-pv-first">
                <div className="imp-pv-first-label">{t('imp.preview.firstMessage')}</div>
                <div className="imp-pv-first-text">{s.preview}</div>
              </div>
            ) : null}
            {items.length ? <ReadTranscript items={items} scroller={scroller} /> : <EmptyState icon={MessageSquare} text={t('imp.preview.empty')} />}
          </div>
        ) : null}
      </div>
    </section>
  );
}

function PreviewSkeleton() {
  return (
    <div className="imp-pv-skel" aria-hidden="true">
      <span className="imp-skel imp-skel-bubble" style={{ width: '58%' }} />
      <span className="imp-skel imp-skel-line" style={{ width: '92%' }} />
      <span className="imp-skel imp-skel-line" style={{ width: '84%' }} />
      <span className="imp-skel imp-skel-line" style={{ width: '40%' }} />
      <span className="imp-skel imp-skel-line sm" style={{ width: '30%', marginTop: 10 }} />
      <span className="imp-skel imp-skel-line sm" style={{ width: '46%' }} />
      <span className="imp-skel imp-skel-bubble" style={{ width: '40%', marginTop: 18 }} />
      <span className="imp-skel imp-skel-line" style={{ width: '88%' }} />
      <span className="imp-skel imp-skel-line" style={{ width: '64%' }} />
    </div>
  );
}
