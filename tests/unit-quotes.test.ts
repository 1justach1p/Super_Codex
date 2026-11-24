import assert from 'node:assert/strict';
import { test } from 'node:test';
import { messageSegments, quoteBlock, quotePreview, quotedMessage, splitQuoted } from '../web/src/quotes.ts';

// Replying to a passage (as in Claude): the quotes and their replies go out as Markdown block
// quotes, the transcript reads them back as quote cards, and a message taken back to the composer
// turns its quotes into cards again.

test('a passage becomes a block quote, blank lines and indentation kept inside it', () => {
  assert.equal(quoteBlock('one\r\n\n  two\n'), '> one\n>\n>   two');
  assert.equal(quoteBlock('\n\n'), '');
});

test('the message: each quote with its reply under it, then the typed text', () => {
  const body = quotedMessage([{ text: 'first passage', reply: ' why? ' }, { text: 'second\npassage' }], '  and this too ');
  assert.equal(body, '> first passage\n\nwhy?\n\n> second\n> passage\n\nand this too');
  assert.equal(quotedMessage([{ text: 'only a quote' }], ''), '> only a quote');
  assert.equal(quotedMessage([], 'plain'), 'plain');
});

test('a message without a quote is one text segment, unchanged', () => {
  const body = '  hello\n\nworld  ';
  assert.deepEqual(messageSegments(body), [{ kind: 'text', text: body }]);
  assert.deepEqual(messageSegments(''), []);
});

test('quotes and text come back in order', () => {
  const body = quotedMessage([{ text: 'a\n\nb', reply: 'r1' }, { text: 'c' }], 'note');
  assert.deepEqual(messageSegments(body), [
    { kind: 'quote', text: 'a\n\nb' },
    { kind: 'text', text: 'r1' },
    { kind: 'quote', text: 'c' },
    { kind: 'text', text: 'note' },
  ]);
});

test('a > line inside a code fence or in the middle of a paragraph is not a quote', () => {
  const fenced = 'look:\n\n```\n> not a quote\n```';
  assert.deepEqual(messageSegments(fenced), [{ kind: 'text', text: fenced }]);
  const inline = 'a line\n> still text';
  assert.deepEqual(messageSegments(inline), [{ kind: 'text', text: inline }]);
  // A line with an info string does not close a fence (CommonMark): what follows is still code.
  const info = '```\ncode\n```js\n\n> not a quote\n```';
  assert.deepEqual(messageSegments(info), [{ kind: 'text', text: info }]);
  // A longer run of the same character closes it; the other character does not.
  assert.deepEqual(messageSegments('```\nx\n````\n\n> q'), [
    { kind: 'text', text: '```\nx\n````' },
    { kind: 'quote', text: 'q' },
  ]);
  const tilde = '```\n~~~\n\n> not a quote\n```';
  assert.deepEqual(messageSegments(tilde), [{ kind: 'text', text: tilde }]);
});

test('bare > lines are no quote: the message is shown as typed, not as an empty bubble', () => {
  assert.deepEqual(messageSegments('>'), [{ kind: 'text', text: '>' }]);
  assert.deepEqual(messageSegments('> \n>\n\nhello'), [{ kind: 'text', text: '> \n>\n\nhello' }]);
  assert.deepEqual(splitQuoted('>'), { quotes: [], text: '>' });
  // Beside a real quote, an empty one is simply left out.
  assert.deepEqual(messageSegments('>\n\n> q\n\nr'), [
    { kind: 'quote', text: 'q' },
    { kind: 'text', text: 'r' },
  ]);
});

test('a quote in the middle of a message', () => {
  assert.deepEqual(messageSegments('before\n\n> q\n\nafter'), [
    { kind: 'text', text: 'before' },
    { kind: 'quote', text: 'q' },
    { kind: 'text', text: 'after' },
  ]);
});

test('back into the composer: quotes become cards, the text between two is the first one’s reply', () => {
  const body = quotedMessage([{ text: 'a', reply: 'r1' }, { text: 'b' }, { text: 'c', reply: 'r3' }], 'typed');
  // r3 comes back with the typed text: the words are kept, only their place moves.
  assert.deepEqual(splitQuoted(body), {
    quotes: [{ text: 'a', reply: 'r1' }, { text: 'b' }, { text: 'c' }],
    text: 'r3\n\ntyped',
  });
  assert.deepEqual(splitQuoted('> q\n\nmy reply'), { quotes: [{ text: 'q' }], text: 'my reply' });
  assert.deepEqual(splitQuoted('> q'), { quotes: [{ text: 'q' }], text: '' });
  // Only leading quotes: a message that starts with text is left alone.
  assert.deepEqual(splitQuoted('hi\n\n> q'), { quotes: [], text: 'hi\n\n> q' });
});

test('a one-line preview for the queue', () => {
  assert.equal(quotePreview('> first line\n> second\n\nmy reply'), '“first line” my reply');
  assert.equal(quotePreview(`> ${'x'.repeat(80)}`, 10), `“${'x'.repeat(9)}…”`);
});
