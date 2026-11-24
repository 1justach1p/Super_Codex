import { spawnSync } from 'node:child_process';
import { isWindows } from './util.ts';

// What commands print, as text. Most programs write UTF-8, but on Windows a console program
// writing into a pipe (ping, ipconfig, dir, cmd's own errors…) uses the console's code page, and
// a command run without a console window cannot be switched to UTF-8 (`chcp 65001` and
// PowerShell's `[Console]::OutputEncoding` do nothing there). So output is read as UTF-8 when it
// is UTF-8, and in the system's console code page otherwise: GBK on a Chinese system, 850 on a
// Western European one, and so on.

/** The upper halves (0x80–0xFF) of the DOS code pages Node's TextDecoder does not know, from Windows' own tables. */
const DOS_PAGES: Record<number, string> = {
  437: 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0',
  720: '\u0080\u0081éâ\u0084à\u0086çêëèïî\u008d\u008e\u008f\u0090ّْô¤ـûùءآأؤ£إئابةتثجحخدذرزسشص«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀ضطظعغفµقكلمنهوىي≡ًٌٍَُِ≈°∙·√ⁿ²■\u00a0',
  737: 'ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩαβγδεζηθικλμνξοπρσςτυφχψ░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀ωάέήϊίόύϋώΆΈΉΊΌΎΏ±≥≤ΪΫ÷≈°∙·√ⁿ²■\u00a0',
  775: 'ĆüéāäģåćłēŖŗīŹÄÅÉæÆōöĢ¢ŚśÖÜø£Ø×¤ĀĪóŻżź”¦©®¬½¼Ł«»░▒▓│┤ĄČĘĖ╣║╗╝ĮŠ┐└┴┬├─┼ŲŪ╚╔╩╦╠═╬Žąčęėįšųūž┘┌█▄▌▐▀ÓßŌŃõÕµńĶķĻļņĒŅ’\u00ad±“¾¶§÷„°∙·¹³²■\u00a0',
  850: 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙýÝ¯´\u00ad±‗¾¶§÷¸°¨·¹³²■\u00a0',
  852: 'ÇüéâäůćçłëŐőîŹÄĆÉĹĺôöĽľŚśÖÜŤťŁ×čáíóúĄąŽžĘę¬źČş«»░▒▓│┤ÁÂĚŞ╣║╗╝Żż┐└┴┬├─┼Ăă╚╔╩╦╠═╬¤đĐĎËďŇÍÎě┘┌█▄ŢŮ▀ÓßÔŃńňŠšŔÚŕŰýÝţ´\u00ad˝˛ˇ˘§÷¸°¨˙űŘř■\u00a0',
  855: 'ђЂѓЃёЁєЄѕЅіІїЇјЈљЉњЊћЋќЌўЎџЏюЮъЪаАбБцЦдДеЕфФгГ«»░▒▓│┤хХиИ╣║╗╝йЙ┐└┴┬├─┼кК╚╔╩╦╠═╬¤лЛмМнНоОп┘┌█▄Пя▀ЯрРсСтТуУжЖвВьЬ№\u00adыЫзЗшШэЭщЩчЧ§■\u00a0',
  857: 'ÇüéâäàåçêëèïîıÄÅÉæÆôöòûùİÖÜø£ØŞşáíóúñÑĞğ¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ºªÊËÈÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµ×ÚÛÙìÿ¯´\u00ad±¾¶§÷¸°¨·¹³²■\u00a0',
  858: 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈ€ÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙýÝ¯´\u00ad±‗¾¶§÷¸°¨·¹³²■\u00a0',
  860: 'ÇüéâãàÁçêÊèÍÔìÃÂÉÀÈôõòÚùÌÕÜ¢£Ù₧ÓáíóúñÑªº¿Ò¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0',
  861: 'ÇüéâäàåçêëèÐðÞÄÅÉæÆôöþûÝýÖÜø£Ø₧ƒáíóúÁÍÓÚ¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0',
  862: 'אבגדהוזחטיךכלםמןנסעףפץצקרשת¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0',
  863: 'ÇüéâÂà¶çêëèïî‗À§ÉÈÊôËÏûù¤ÔÜ¢£ÙÛƒ¦´óú¨¸³¯Î⌐¬½¼¾«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0',
  865: 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø₧ƒáíóúñÑªº¿⌐¬½¼¡«¤░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0',
  869: '\u0080\u0081\u0082\u0083\u0084\u0085Ά\u0087·¬¦‘’Έ―ΉΊΪΌ\u0093\u0094ΎΫ©Ώ²³ά£έήίϊΐόύΑΒΓΔΕΖΗ½ΘΙ«»░▒▓│┤ΚΛΜΝ╣║╗╝ΞΟ┐└┴┬├─┼ΠΡ╚╔╩╦╠═╬ΣΤΥΦΧΨΩαβγ┘┌█▄δε▀ζηθικλμνξοπρσςτ΄\u00ad±υφχ§ψ΅°¨ωϋΰώ■\u00a0',
};

/** TextDecoder's names for the console code pages it knows. */
function label(cp: number): string | undefined {
  switch (cp) {
    case 936:
      return 'gb18030';
    case 950:
      return 'big5';
    case 932:
      return 'shift_jis';
    case 949:
      return 'euc-kr';
    case 866:
      return 'ibm866';
    case 874:
      return 'windows-874';
    case 20866:
      return 'koi8-r';
    case 21866:
      return 'koi8-u';
    default:
      return cp >= 1250 && cp <= 1258 ? `windows-${cp}` : cp >= 28591 && cp <= 28606 ? `iso-8859-${cp - 28590}` : undefined;
  }
}

let detected: number | null | undefined;

/** The code page console programs write in here (Windows only; `undefined` elsewhere, or when it is UTF-8). */
export function consoleCodePage(): number | undefined {
  if (detected === undefined) {
    detected = null;
    if (isWindows) {
      try {
        // "Active code page: 936" in the system's language; the number comes last.
        const r = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'chcp'], { windowsHide: true, timeout: 5000, encoding: 'latin1' });
        const m = /(\d{3,5})\D*$/.exec(r.stdout ?? '');
        if (m) detected = Number(m[1]);
      } catch {
        /* no console code page to fall back to */
      }
    }
  }
  return detected && detected !== 65001 ? detected : undefined;
}

/** For tests: pretend console programs write in `cp` (`null`: only UTF-8; `undefined`: ask the system again). */
export function setConsoleCodePage(cp: number | null | undefined): void {
  detected = cp;
}

/** Bytes at the end of `b` that begin a UTF-8 character still waiting for the rest of it. */
function unfinished(b: Uint8Array): number {
  for (let i = 1; i <= Math.min(3, b.length); i++) {
    const c = b[b.length - i];
    if ((c & 0xc0) === 0x80) continue;
    const need = c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : c >= 0xc0 ? 2 : 1;
    return need > i ? i : 0;
  }
  return 0;
}

const EMPTY = Buffer.alloc(0);

/**
 * One output stream (stdout or stderr) of a command, chunk by chunk. A chunk that is UTF-8 is
 * read as UTF-8; one that is not is read in the console code page — streaming, so a double-byte
 * character cut between two chunks still comes out whole. Plain ASCII after such a chunk goes the
 * same way (it reads the same in both, and may be the second half of a character).
 */
export class ConsoleDecoder {
  private held: Buffer = EMPTY;
  private readonly utf8 = new TextDecoder('utf-8', { fatal: true });
  private readonly lenient = new TextDecoder('utf-8');
  private readonly legacy: ((b: Uint8Array, stream: boolean) => string) | undefined;
  private legacyLast = false;

  /** `cp`: the code page to fall back to (the console's by default; `null`: none, UTF-8 only). */
  constructor(cp: number | null = consoleCodePage() ?? null) {
    this.legacy = cp ? legacyDecoder(cp) : undefined;
  }

  decode(chunk: Uint8Array): string {
    if (!this.legacy) return this.lenient.decode(chunk, { stream: true });
    let b: Uint8Array = this.held.length ? Buffer.concat([this.held, chunk]) : chunk;
    const keep = unfinished(b);
    const tail = keep ? b.subarray(b.length - keep) : EMPTY;
    if (keep) b = b.subarray(0, b.length - keep);
    const out = this.text(b, true);
    // What looked like the start of a UTF-8 character ends a chunk read in the code page: it is
    // (part of) a double-byte character of that page, so that decoder gets it now. Held over, it
    // could pass for UTF-8 with the next chunk's first byte (GBK `CB`|`B5` "说" read as "˵").
    if (keep && this.legacyLast) {
      this.held = EMPTY;
      return out + this.legacy(tail, true);
    }
    this.held = keep ? Buffer.from(tail) : EMPTY;
    return out;
  }

  /** What is left once the stream has ended. */
  end(): string {
    if (!this.legacy) return this.lenient.decode();
    const b = this.held;
    this.held = EMPTY;
    return this.text(b, false);
  }

  private text(b: Uint8Array, stream: boolean): string {
    const legacy = this.legacy!;
    if (!b.length) return this.legacyLast && !stream ? legacy(b, false) : '';
    if (this.legacyLast && isAscii(b)) return legacy(b, stream);
    try {
      const s = this.utf8.decode(b);
      // A double-byte character left open by the previous chunk will not be finished now.
      const rest = this.legacyLast ? legacy(EMPTY, false) : '';
      this.legacyLast = false;
      return rest + s;
    } catch {
      this.legacyLast = true;
      return legacy(b, stream);
    }
  }
}

function isAscii(b: Uint8Array): boolean {
  for (let i = 0; i < b.length; i++) if (b[i] >= 0x80) return false;
  return true;
}

function legacyDecoder(cp: number): ((b: Uint8Array, stream: boolean) => string) | undefined {
  const page = DOS_PAGES[cp];
  if (page) {
    return (b) => {
      let s = '';
      for (let i = 0; i < b.length; i++) s += b[i] < 0x80 ? String.fromCharCode(b[i]) : page[b[i] - 0x80];
      return s;
    };
  }
  const name = label(cp);
  if (!name) return undefined;
  let dec: TextDecoder;
  try {
    dec = new TextDecoder(name);
  } catch {
    return undefined;
  }
  return (b, stream) => dec.decode(b, { stream });
}
