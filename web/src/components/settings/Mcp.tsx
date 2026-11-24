import '../../i18n/mcp.ts';
import '../../styles/mcp.css';
import { ArrowLeft, ChevronRight, Download, Pencil, Plug, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import type { McpCandidate, McpServerConfig, McpServerState } from '../../../../shared/mcp-types.ts';
import { ApiError, http } from '../../api.ts';
import { t as tr, useT } from '../../i18n/index.ts';
import { actions, toast, useStore } from '../../store.ts';
import { Button, Collapse, EmptyState, Field, IconButton, Segmented, Spinner, Switch } from '../../ui.tsx';
import { cx } from '../../util.ts';
import { Checkbox, ChipsInput, KeyValueRows, Pane, Section, Stepper } from './shared.tsx';

// Settings → MCP servers: the servers whose tools the agent may use, their state, and bringing
// over the ones already configured in other harnesses.

const mcpApi = {
  list: () => http.get<McpServerState[]>('/api/mcp'),
  save: (name: string, cfg: Partial<McpServerConfig>) => http.request<McpServerState>('PUT', `/api/mcp/${encodeURIComponent(name)}`, cfg),
  remove: (name: string) => http.del(`/api/mcp/${encodeURIComponent(name)}`),
  restart: (name: string) => http.post<McpServerState>(`/api/mcp/${encodeURIComponent(name)}/restart`),
  discover: () => http.get<McpCandidate[]>('/api/mcp/discover'),
  importKeys: (keys: string[]) => http.post<McpServerState[]>('/api/mcp/import', { keys }),
};

const NAME_RE = /^[A-Za-z0-9_-]{1,48}$/;

/** `key.one` / `key.other` by count. */
const pluralKey = (key: string, n: number) => tr(`${key}.${n === 1 ? 'one' : 'other'}`, { n });

function errText(e: unknown): string {
  return e instanceof ApiError ? e.message : e instanceof Error ? e.message : String(e);
}

function putLocal(s: McpServerState): void {
  useStore.setState((st) => {
    const list = st.mcp ?? [];
    const i = list.findIndex((x) => x.name === s.name);
    const next = i >= 0 ? list.map((x, k) => (k === i ? s : x)) : [...list, s];
    return { mcp: next.sort((a, b) => a.name.localeCompare(b.name)) };
  });
}

type View = { kind: 'list' } | { kind: 'edit'; name?: string } | { kind: 'import' };

export function McpTab() {
  const t = useT();
  const servers = useStore((s) => s.mcp);
  const [view, setView] = useState<View>({ kind: 'list' });

  useEffect(() => {
    mcpApi.list().then(
      (list) => useStore.setState({ mcp: list }),
      (e) => toast(errText(e), 'error'),
    );
  }, []);

  if (view.kind === 'edit') return <Editor server={servers?.find((s) => s.name === view.name)} existing={servers ?? []} onDone={() => setView({ kind: 'list' })} />;
  if (view.kind === 'import') return <ImportView onDone={() => setView({ kind: 'list' })} />;

  return (
    <Pane
      title={t('settings.tab.mcp')}
      desc={t('mcp.desc')}
      actions={
        <>
          <Button size="sm" icon={Download} onClick={() => setView({ kind: 'import' })}>
            {t('mcp.import')}
          </Button>
          <Button size="sm" variant="primary" icon={Plus} onClick={() => setView({ kind: 'edit' })}>
            {t('mcp.add')}
          </Button>
        </>
      }
    >
      {servers === null ? (
        <div className="mcp-list">
          {[0, 1].map((i) => (
            <div key={i} className="mcp-card st-skel" style={{ height: 62 }} />
          ))}
        </div>
      ) : servers.length === 0 ? (
        <EmptyState icon={Plug} title={t('mcp.empty.title')} text={t('mcp.empty.text')}>
          <div className="mcp-empty-actions">
            <Button icon={Download} onClick={() => setView({ kind: 'import' })}>
              {t('mcp.import')}
            </Button>
            <Button variant="primary" icon={Plus} onClick={() => setView({ kind: 'edit' })}>
              {t('mcp.add')}
            </Button>
          </div>
        </EmptyState>
      ) : (
        <div className="mcp-list">
          {servers.map((s, i) => (
            <ServerCard key={s.name} server={s} index={i} onEdit={() => setView({ kind: 'edit', name: s.name })} />
          ))}
        </div>
      )}
    </Pane>
  );
}

function summaryOf(s: McpServerConfig): string {
  return s.type === 'stdio' ? [s.command, ...(s.args ?? [])].join(' ') : (s.url ?? '');
}

function ServerCard({ server: s, index, onEdit }: { server: McpServerState; index: number; onEdit: () => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const off = new Set(s.disabledTools ?? []);
  const enabledTools = s.tools.filter((x) => x.enabled).length;

  const save = async (patch: Partial<McpServerConfig>) => {
    try {
      putLocal(await mcpApi.save(s.name, { ...s, ...patch }));
    } catch (e) {
      toast(errText(e), 'error');
    }
  };
  const restart = async () => {
    setBusy(true);
    try {
      putLocal(await mcpApi.restart(s.name));
    } catch (e) {
      toast(errText(e), 'error');
    } finally {
      setBusy(false);
    }
  };
  const remove = () =>
    actions.confirm({
      title: t('mcp.delete.title', { name: s.name }),
      message: t('mcp.delete.text'),
      confirmLabel: t('mcp.delete'),
      danger: true,
      onConfirm: async () => {
        await mcpApi.remove(s.name);
        useStore.setState((st) => ({ mcp: (st.mcp ?? []).filter((x) => x.name !== s.name) }));
      },
    });

  const state = busy ? 'connecting' : s.state;
  return (
    <div className={cx('mcp-card', open && 'open', state)} style={{ '--i': Math.min(index, 10) } as CSSProperties}>
      <div className="mcp-card-head">
        <button type="button" className="mcp-card-main" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          <ChevronRight size={14} strokeWidth={1.9} className="mcp-chev" />
          <span className={cx('mcp-dot', state)} aria-hidden>
            {state === 'connecting' ? <Spinner size={11} /> : null}
          </span>
          <span className="mcp-card-text">
            <span className="mcp-card-title">
              <span className="mcp-name ellipsis">{s.name}</span>
              <span className="badge">{t(`mcp.kind.${s.type}`)}</span>
              {s.source ? (
                <span className="badge" title={t('mcp.from', { source: s.source })}>
                  {s.source}
                </span>
              ) : null}
            </span>
            <span className="mcp-sub ellipsis">
              <span className={cx('mcp-state', state)}>{t(`mcp.state.${state}`)}</span>
              {state === 'ready' ? <span> · {pluralKey('mcp.tools', enabledTools)}</span> : null}
              <span className="mcp-cmd mono"> · {summaryOf(s)}</span>
            </span>
          </span>
        </button>
        <Switch checked={s.enabled} onChange={(enabled) => void save({ enabled })} label={t('mcp.enable')} />
      </div>
      <Collapse open={open}>
        <div className="mcp-card-body">
          {s.error ? <div className="mcp-error">{s.error}</div> : null}
          {s.state === 'ready' ? (
            <>
              <div className="mcp-tools-title">
                {t('mcp.tools.title')}
                {s.serverName ? (
                  <span className="mcp-server-info">
                    {s.serverName}
                    {s.serverVersion ? ` ${s.serverVersion}` : ''}
                  </span>
                ) : null}
              </div>
              {s.tools.length ? (
                <div className="mcp-tools">
                  {s.tools.map((tool) => (
                    <label key={tool.name} className={cx('mcp-tool', !tool.enabled && 'off')}>
                      <Checkbox
                        checked={tool.enabled}
                        label={tool.name}
                        onChange={(on) => {
                          const next = new Set(off);
                          if (on) next.delete(tool.name);
                          else next.add(tool.name);
                          void save({ disabledTools: [...next] });
                        }}
                      />
                      <span className="mcp-tool-text">
                        <span className="mcp-tool-name mono">
                          {tool.name}
                          {tool.readOnly ? <span className="badge">{t('mcp.tools.readOnly')}</span> : null}
                        </span>
                        {tool.description ? <span className="mcp-tool-desc">{tool.description}</span> : null}
                      </span>
                    </label>
                  ))}
                </div>
              ) : (
                <div className="hint">{t('mcp.tools.none')}</div>
              )}
            </>
          ) : null}
          <div className="mcp-card-actions">
            <Button size="sm" icon={RefreshCw} busy={busy} disabled={!s.enabled} onClick={() => void restart()}>
              {t('mcp.restart')}
            </Button>
            <Button size="sm" icon={Pencil} onClick={onEdit}>
              {t('mcp.edit')}
            </Button>
            <Button size="sm" variant="ghost" icon={Trash2} onClick={remove}>
              {t('mcp.delete')}
            </Button>
          </div>
        </div>
      </Collapse>
    </div>
  );
}

function Back({ onClick }: { onClick: () => void }) {
  const t = useT();
  return <IconButton icon={ArrowLeft} label={t('common.back')} onClick={onClick} />;
}

function Editor({ server, existing, onDone }: { server?: McpServerState; existing: McpServerState[]; onDone: () => void }) {
  const t = useT();
  const [name, setName] = useState(server?.name ?? '');
  const [type, setType] = useState<McpServerConfig['type']>(server?.type ?? 'stdio');
  const [command, setCommand] = useState(server?.command ?? '');
  const [args, setArgs] = useState<string[]>(server?.args ?? []);
  const [env, setEnv] = useState<Record<string, string>>(server?.env ?? {});
  const [cwd, setCwd] = useState(server?.cwd ?? '');
  const [url, setUrl] = useState(server?.url ?? '');
  const [headers, setHeaders] = useState<Record<string, string>>(server?.headers ?? {});
  const [timeoutSecs, setTimeoutSecs] = useState(server?.timeoutSecs ?? 120);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const validate = (): string => {
    const n = name.trim();
    if (!NAME_RE.test(n)) return t('mcp.err.name');
    if (!server && existing.some((s) => s.name === n)) return t('mcp.err.exists');
    if (type === 'stdio') return command.trim() ? '' : t('mcp.err.command');
    return /^https?:\/\/\S+$/i.test(url.trim()) ? '' : t('mcp.err.url');
  };

  const submit = async () => {
    const problem = validate();
    setError(problem);
    if (problem) return;
    setBusy(true);
    try {
      const cfg: Partial<McpServerConfig> =
        type === 'stdio'
          ? { type, command: command.trim(), args, env, cwd: cwd.trim() || undefined, timeoutSecs, enabled: server?.enabled ?? true, disabledTools: server?.disabledTools }
          : { type, url: url.trim(), headers, timeoutSecs, enabled: server?.enabled ?? true, disabledTools: server?.disabledTools };
      putLocal(await mcpApi.save(name.trim(), cfg));
      onDone();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Pane
      title={server ? t('mcp.editor.edit', { name: server.name }) : t('mcp.editor.new')}
      back={<Back onClick={onDone} />}
      actions={
        <Button size="sm" variant="primary" busy={busy} onClick={() => void submit()}>
          {busy ? t('mcp.saving') : t('mcp.save')}
        </Button>
      }
    >
      <form
        className="mcp-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label={t('mcp.field.name')} hint={server ? undefined : t('mcp.field.name.hint')}>
          <input className="input mono" value={name} disabled={!!server} autoFocus={!server} spellCheck={false} autoCapitalize="off" placeholder="github" onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label={t('mcp.field.kind')}>
          <Segmented
            value={type}
            onChange={setType}
            options={[
              { value: 'stdio', label: t('mcp.kind.stdio') },
              { value: 'http', label: t('mcp.kind.http') },
              { value: 'sse', label: t('mcp.kind.sse') },
            ]}
          />
        </Field>
        {type === 'stdio' ? (
          <>
            <Field label={t('mcp.field.command')}>
              <input className="input mono" value={command} spellCheck={false} autoCapitalize="off" placeholder={t('mcp.field.command.ph')} onChange={(e) => setCommand(e.target.value)} />
            </Field>
            <Field label={t('mcp.field.args')}>
              <ChipsInput value={args} onChange={setArgs} placeholder={t('mcp.field.args.ph')} ariaLabel={t('mcp.field.args')} />
            </Field>
            <Field label={t('mcp.field.env')} hint={t('mcp.secret.hint')}>
              <KeyValueRows value={env} onChange={setEnv} keyPlaceholder={t('mcp.key')} valuePlaceholder={t('mcp.value')} addLabel={t('mcp.addRow')} />
            </Field>
            <Field label={t('mcp.field.cwd')}>
              <input className="input mono" value={cwd} spellCheck={false} placeholder={t('mcp.field.cwd.ph')} onChange={(e) => setCwd(e.target.value)} />
            </Field>
          </>
        ) : (
          <>
            <Field label={t('mcp.field.url')}>
              <input className="input mono" type="url" inputMode="url" value={url} spellCheck={false} autoCapitalize="off" placeholder="https://example.com/mcp" onChange={(e) => setUrl(e.target.value)} />
            </Field>
            <Field label={t('mcp.field.headers')} hint={t('mcp.secret.hint')}>
              <KeyValueRows value={headers} onChange={setHeaders} keyPlaceholder={t('mcp.key')} valuePlaceholder={t('mcp.value')} addLabel={t('mcp.addRow')} />
            </Field>
          </>
        )}
        <Field label={t('mcp.field.timeout')}>
          <Stepper value={timeoutSecs} min={10} max={1800} step={30} onChange={setTimeoutSecs} suffix={t('mcp.field.timeout.unit')} label={t('mcp.field.timeout')} />
        </Field>
        {error ? (
          <div className="mcp-error" role="alert">
            {error}
          </div>
        ) : null}
        <button type="submit" hidden />
      </form>
    </Pane>
  );
}

function ImportView({ onDone }: { onDone: () => void }) {
  const t = useT();
  const [found, setFound] = useState<McpCandidate[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    mcpApi.discover().then(
      (list) => {
        setFound(list);
        setPicked(new Set(list.filter((c) => !c.exists).map((c) => c.key)));
      },
      (e) => {
        toast(errText(e), 'error');
        setFound([]);
      },
    );
  }, []);

  const groups = useMemo(() => {
    const m = new Map<string, McpCandidate[]>();
    for (const c of found ?? []) m.set(c.sourceLabel, [...(m.get(c.sourceLabel) ?? []), c]);
    return [...m.entries()];
  }, [found]);

  const go = async () => {
    setBusy(true);
    try {
      const out = await mcpApi.importKeys([...picked]);
      for (const s of out) putLocal(s);
      toast(pluralKey('mcp.import.done', out.length), 'success');
      onDone();
    } catch (e) {
      toast(errText(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Pane
      title={t('mcp.import.title')}
      desc={t('mcp.import.desc')}
      back={<Back onClick={onDone} />}
      actions={
        <Button size="sm" variant="primary" busy={busy} disabled={!picked.size} onClick={() => void go()}>
          {pluralKey('mcp.import.go', picked.size)}
        </Button>
      }
    >
      {found === null ? (
        <div className="mcp-list">
          {[0, 1, 2].map((i) => (
            <div key={i} className="mcp-card st-skel" style={{ height: 48 }} />
          ))}
        </div>
      ) : !found.length ? (
        <EmptyState icon={Plug} text={t('mcp.import.none')} />
      ) : (
        groups.map(([label, list]) => (
          <Section key={label} title={label}>
            <div className="mcp-cands">
              {list.map((c) => (
                <label key={c.key} className={cx('mcp-cand', c.exists && 'exists')}>
                  <Checkbox
                    checked={picked.has(c.key)}
                    label={c.name}
                    onChange={(on) => {
                      const next = new Set(picked);
                      if (on) next.add(c.key);
                      else next.delete(c.key);
                      setPicked(next);
                    }}
                  />
                  <span className="mcp-tool-text">
                    <span className="mcp-tool-name">
                      <span className="mono">{c.name}</span>
                      <span className="badge">{t(`mcp.kind.${c.type}`)}</span>
                      {c.exists ? <span className="badge">{t('mcp.import.exists')}</span> : null}
                    </span>
                    <span className="mcp-tool-desc mono ellipsis">{c.summary}</span>
                  </span>
                </label>
              ))}
            </div>
          </Section>
        ))
      )}
    </Pane>
  );
}
