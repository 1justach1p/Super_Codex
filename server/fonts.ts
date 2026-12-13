import { execFile } from 'node:child_process';

// The font families installed on this computer, for the font picker in Settings (a list like
// Lyricify's "font selection tool"). Read once — it takes a moment — and kept until asked again.

let cached: Promise<string[]> | undefined;

function run(file: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true, encoding: 'utf8' }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

/** fc-list separates aliases with commas. An escaped backslash can itself precede a separator. */
export function parseFontFamilies(out: string): string[] {
  return (out.match(/(?:\\[^\r\n]|[^\\,\r\n])+/g) ?? []).map((name) => name.replace(/\\([\\,:-])/g, '$1'));
}

async function read(): Promise<string[]> {
  let names: string[] = [];
  if (process.platform === 'win32') {
    // The family names DirectWrite knows — the ones the browser engine resolves. GDI's list is
    // not: it names each weight a family of its own, cut to 31 characters ("Anthropic Sans Web
    // Text Extrabo"), and such names never match. WPF's list has DirectWrite's grouping; GDI's
    // is only the fallback when WPF is missing.
    const wpf = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Add-Type -AssemblyName PresentationCore; [System.Windows.Media.Fonts]::SystemFontFamilies | ForEach-Object { $_.Source }';
    const gdi = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; Add-Type -AssemblyName System.Drawing; (New-Object System.Drawing.Text.InstalledFontCollection).Families | ForEach-Object { $_.Name }';
    const ps = (script: string) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], 30_000);
    names = (await ps(wpf).catch(() => ps(gdi))).split(/\r?\n/);
    // WPF's composite stand-ins ("Global User Interface"…) are not fonts.
    names = names.filter((n) => !/^Global (User Interface|Monospace|Sans Serif|Serif)$/.test(n.trim()) && !n.includes('#'));
  } else if (process.platform === 'darwin') {
    const out = JSON.parse(await run('system_profiler', ['-json', 'SPFontsDataType'], 60_000)) as { SPFontsDataType?: { typefaces?: { family?: string }[] }[] };
    for (const f of out.SPFontsDataType ?? []) for (const tf of f.typefaces ?? []) if (tf.family) names.push(tf.family);
  } else {
    names = parseFontFamilies(await run('fc-list', ['--format=%{family}\n'], 30_000));
  }
  // Vertical CJK variants ("@Microsoft YaHei") and hidden system faces (".SF NS") are not for picking.
  const seen = new Set<string>();
  for (const n of names) {
    const name = n.trim();
    if (name && !name.startsWith('@') && !name.startsWith('.')) seen.add(name);
  }
  return [...seen].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
}

export function installedFonts(refresh = false): Promise<string[]> {
  if (refresh || !cached) {
    cached = read().catch((e) => {
      cached = undefined;
      throw e;
    });
  }
  return cached;
}
