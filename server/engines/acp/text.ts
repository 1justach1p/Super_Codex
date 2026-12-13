import { isUtf8 } from 'node:buffer';
import iconv from 'iconv-lite';

// ACP carries Unicode strings, not the file's encoding. Keep the BOM out of the
// agent's text and reconstruct it on write, even when only part of a file was read.
export interface AcpText {
  text: string;
  encoding: 'utf8' | 'utf16le' | 'utf16be' | 'gbk';
  bom: boolean;
}

export function decodeAcpText(bytes: Buffer): AcpText {
  const le = bytes[0] === 0xff && bytes[1] === 0xfe;
  const be = bytes[0] === 0xfe && bytes[1] === 0xff;
  const utf8Bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const bom = le || be || utf8Bom;
  const utf8 = isUtf8(bytes);
  const encoding = le ? 'utf16le' : be ? 'utf16be' : utf8Bom || utf8 ? 'utf8' : 'gbk';
  const text = iconv.decode(bytes, encoding);
  // Do not guess arbitrary binary/legacy data is GBK. Both the input bytes and
  // the edited text must round-trip exactly; a decoder fallback is not a repair.
  const roundTrips = encoding === 'utf8' ? utf8 : iconv.encode(text, encoding, { addBOM: bom }).equals(bytes);
  const ambiguous = encoding === 'gbk' && !/\p{Script=Han}/u.test(text);
  if (!roundTrips || ambiguous || text.includes('\0') || /\p{Surrogate}/u.test(text)) {
    throw new Error('Not losslessly decodable text (expected UTF-8, BOM-marked UTF-16 or GBK).');
  }
  return { text, encoding, bom };
}

export function encodeAcpText(text: string, original?: AcpText): Buffer {
  const encoding = original?.encoding ?? 'utf8';
  if (text.includes('\0') || /\p{Surrogate}/u.test(text)) throw new Error('Invalid text content.');
  const bytes = iconv.encode(text, encoding, { addBOM: original?.bom });
  if (encoding === 'gbk' && iconv.decode(bytes, encoding) !== text) throw new Error('The new text cannot be represented in GBK without losing characters.');
  return bytes;
}
