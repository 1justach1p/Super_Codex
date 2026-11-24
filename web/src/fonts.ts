// The fonts offered in Settings, as Claude offers them (Anthropic Sans, Anthropic Serif,
// Atkinson Hyperlegible Next), each as a font list that ends in fonts this system has.
//
// Anthropic's typefaces belong to Anthropic and are not shipped here: they are used when they are
// installed on the system, otherwise the closest installed fonts stand in. Atkinson Hyperlegible
// Next (SIL Open Font License) comes with the app (styles/fonts.css), after any installed copy.
// Chinese falls back to Microsoft YaHei UI / PingFang SC, as it does in Claude.

export interface FontChoice {
  id: string;
  /** The typeface's own name, shown in the picker set in that face. */
  name: string;
  /** Every family name an installed copy may carry ("Anthropic Sans", "AnthropicSans", …). */
  names: string[];
  css: string;
  /** Font lists an earlier version saved for this choice. */
  legacy?: string[];
  /** Comes with the app, so it is always there. */
  bundled?: boolean;
}

const q = (names: string[]) => names.map((n) => `"${n}"`).join(', ');

// The names installed copies go by, as the browser engine (DirectWrite) knows them: the static
// TTF instances circulating as "AnthropicSans Text" / "AnthropicSerif Text" / "AnthropicMono",
// the variable web files as "Anthropic Mono Web"… (Their GDI names, like "Anthropic Serif Web
// Text Medium", never resolve.)
const SANS = ['Anthropic Sans', 'AnthropicSans Text', 'Anthropic Sans Text', 'AnthropicSans', 'Anthropic Sans Web'];
const SERIF = ['Anthropic Serif', 'AnthropicSerif Text', 'Anthropic Serif Text', 'AnthropicSerif', 'Anthropic Serif Web'];
const MONO = ['Anthropic Mono', 'AnthropicMono', 'Anthropic Mono Web'];
const ATKINSON = ['Atkinson Hyperlegible Next', 'AtkinsonHyperlegibleNext'];
/** The name lists of the version before. */
const OLD_SANS = ['Anthropic Sans', 'AnthropicSans', 'Anthropic Sans Web', 'Anthropic Sans Text'];
const OLD_SERIF = ['Anthropic Serif', 'AnthropicSerif', 'Anthropic Serif Web', 'Anthropic Serif Text'];

export const UI_FONTS: FontChoice[] = [
  {
    id: 'anthropic-sans',
    name: 'Anthropic Sans',
    names: SANS,
    css: `${q(SANS)}, "Neue Haas Grotesk Text Pro", "Segoe UI", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif`,
    legacy: [
      '"Anthropic Sans", "Neue Haas Grotesk Text Pro", "Segoe UI", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif',
      `${q(OLD_SANS)}, "Neue Haas Grotesk Text Pro", "Segoe UI", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif`,
    ],
  },
  {
    id: 'anthropic-serif',
    name: 'Anthropic Serif',
    names: SERIF,
    css: `${q(SERIF)}, "Georgia Pro", Georgia, "Noto Serif SC", "Source Han Serif SC", "Songti SC", "PingFang SC", "Microsoft YaHei UI", serif`,
    legacy: [`${q(OLD_SERIF)}, "Georgia Pro", Georgia, "Noto Serif SC", "Source Han Serif SC", "Songti SC", "Microsoft YaHei UI", serif`],
  },
  {
    id: 'atkinson',
    name: 'Atkinson Hyperlegible Next',
    names: ATKINSON,
    css: `${q(ATKINSON)}, "Atkinson Hyperlegible Next Web", "Segoe UI", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif`,
    bundled: true,
  },
];

export const CODE_FONTS: FontChoice[] = [
  {
    id: 'anthropic-mono',
    name: 'Anthropic Mono',
    names: MONO,
    css: `${q(MONO)}, "JetBrains Mono", "Cascadia Mono", Consolas, "Sarasa Mono SC", "Microsoft YaHei UI", monospace`,
    legacy: ['"Anthropic Mono", "JetBrains Mono", "Cascadia Mono", Consolas, "Sarasa Mono SC", "Microsoft YaHei UI", monospace'],
  },
];

export function choiceOf(css: string, list: FontChoice[]): FontChoice | undefined {
  const v = css.trim();
  return v ? list.find((c) => c.css === v || c.legacy?.includes(v)) : undefined;
}

/** A font list saved by an earlier version for one of the choices, as that choice reads now. */
export function currentCss(css: string): string {
  const v = css.trim();
  return [...UI_FONTS, ...CODE_FONTS].find((c) => c.legacy?.includes(v))?.css ?? css;
}

const seen = new Map<string, boolean>();

/** Whether a font of this name is installed (it changes how a sample measures against the generic families). */
export function fontInstalled(name: string): boolean {
  const hit = seen.get(name);
  if (hit !== undefined) return hit;
  let found = false;
  try {
    const ctx = document.createElement('canvas').getContext('2d');
    if (ctx) {
      const sample = 'mmmmmmmmmmlli WQ@#0123 AaBbGg';
      const width = (family: string) => {
        ctx.font = `72px ${family}`;
        return ctx.measureText(sample).width;
      };
      found = ['monospace', 'serif', 'sans-serif'].some((g) => width(`"${name}", ${g}`) !== width(g));
    }
  } catch {
    /* no canvas: assume it is not there */
  }
  seen.set(name, found);
  return found;
}

/** The typeface is really shown (bundled, or installed), rather than a stand-in. */
export function fontAvailable(c: FontChoice): boolean {
  return !!c.bundled || c.names.some(fontInstalled);
}
