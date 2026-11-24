// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// Icon picker (port of IconPicker): search the built-in set by name, display name and
// keywords; picking an icon selects it and closes, like the original. A colour row tints
// single-colour logos and the fallback initials (`Provider.color`).
import { Check, Search, X } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import { useT } from '../../../i18n/index.ts';
import { useStore } from '../../../store.ts';
import { Button, EmptyState, Modal } from '../../../ui.tsx';
import { cx } from '../../../util.ts';
import { ICONS } from './iconManifest.ts';
import { ProviderIconBox } from './ProviderIcon.tsx';

const SWATCHES = ['#3b82f6', '#06b6d4', '#10b981', '#84cc16', '#f59e0b', '#f97316', '#ef4444', '#ec4899', '#8b5cf6', '#6366f1', '#64748b'];

/** Chinese names of vendors whose upstream keywords are Latin only. */
const CN_KEYWORDS: Record<string, string> = {
  zhipu: '智谱 清言',
  chatglm: '智谱 清言',
  kimi: '月之暗面',
  qwen: '通义 千问 阿里',
  qianwenai: '千问',
  bailian: '百炼 阿里云',
  alibaba: '阿里巴巴 阿里云',
  doubao: '豆包 字节',
  huoshan: '火山引擎 方舟',
  bytedance: '字节跳动',
  deepseek: '深度求索',
  hunyuan: '混元 腾讯',
  tencent: '腾讯',
  baidu: '百度 千帆',
  wenxin: '文心 百度',
  minimax: '稀宇 海螺',
  stepfun: '阶跃星辰',
  zeroone: '零一万物',
  yi: '零一万物',
  siliconflow: '硅基流动',
  modelscope: '魔搭',
  longcat: '美团',
  xiaomimimo: '小米',
  huawei: '华为 盘古',
  ucloud: '优云智算',
  ppio: '派欧云',
  shengsuanyun: '胜算云',
  streamlake: '快手 万擎',
  ollama: '本地',
  lmstudio: '本地',
};

export function searchIcons(query: string): typeof ICONS {
  const q = query.trim().toLowerCase();
  if (!q) return ICONS;
  return ICONS.filter((e) => e.n.includes(q) || e.d.toLowerCase().includes(q) || (e.k ?? []).some((k) => k.toLowerCase().includes(q)) || !!CN_KEYWORDS[e.n]?.includes(q));
}

export function IconPicker({ icon, color, name, onChange, onClose }: { icon: string; color: string; name: string; onChange: (icon: string, color: string) => void; onClose: () => void }) {
  const t = useT();
  const isMobile = useStore((s) => s.isMobile);
  const [q, setQ] = useState('');
  const list = useMemo(() => searchIcons(q), [q]);
  const custom = color && !SWATCHES.includes(color.toLowerCase());
  return (
    <Modal title={t('pv.ip.title')} onClose={onClose} width={640} className="st-sheet pv-ip">
      <div className="pv-ip-top">
        <ProviderIconBox icon={icon || undefined} name={name || '?'} color={color || undefined} size={44} exact={!!icon} />
        <div className="grow pv-ip-colors">
          <div className="st-row-label">{t('pv.ip.color')}</div>
          <div className="pv-swatches" role="radiogroup" aria-label={t('pv.ip.color')}>
            <button type="button" role="radio" aria-checked={!color} className={cx('pv-swatch auto', !color && 'on')} title={t('pv.ip.colorAuto')} aria-label={t('pv.ip.colorAuto')} onClick={() => onChange(icon, '')}>
              {!color ? <Check size={12} strokeWidth={2.6} /> : null}
            </button>
            {SWATCHES.map((c) => (
              <button key={c} type="button" role="radio" aria-checked={color.toLowerCase() === c} className={cx('pv-swatch', color.toLowerCase() === c && 'on')} style={{ '--sw': c } as CSSProperties} title={c} aria-label={c} onClick={() => onChange(icon, c)}>
                {color.toLowerCase() === c ? <Check size={12} strokeWidth={2.6} /> : null}
              </button>
            ))}
            <label className={cx('pv-swatch pick', custom && 'on')} style={custom ? ({ '--sw': color } as CSSProperties) : undefined} title={t('pv.ip.color')}>
              <input type="color" value={/^#[0-9a-f]{6}$/i.test(color) ? color : '#888888'} onChange={(e) => onChange(icon, e.target.value)} aria-label={t('pv.ip.color')} />
            </label>
          </div>
          <div className="hint">{t('pv.ip.colorHint')}</div>
        </div>
      </div>
      <div className="pv-ip-search">
        <div className="st-search grow">
          <Search size={14} strokeWidth={1.8} />
          <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('pv.ip.search')} aria-label={t('pv.ip.search')} autoFocus={!isMobile} spellCheck={false} autoComplete="off" />
        </div>
        {icon ? (
          <Button variant="ghost" icon={X} onClick={() => onChange('', color)}>
            {t('pv.ip.clear')}
          </Button>
        ) : null}
      </div>
      <h3 className="st-group-title">{t('pv.ip.builtin')}</h3>
      {list.length === 0 ? (
        <EmptyState icon={Search} title={t('pv.ip.none')} />
      ) : (
        <div className="pv-ip-grid">
          {list.map((e) => {
            const on = icon === e.n;
            return (
              <button
                key={e.n}
                type="button"
                aria-pressed={on}
                className={cx('pv-ip-tile', on && 'on')}
                title={e.d}
                onClick={() => {
                  onChange(e.n, '');
                  onClose();
                }}
              >
                <ProviderIconBox icon={e.n} name={e.d} size={36} exact />
                <span className="pv-ip-name ellipsis">{e.d}</span>
              </button>
            );
          })}
        </div>
      )}
    </Modal>
  );
}
