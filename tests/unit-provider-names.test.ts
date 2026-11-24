import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Provider } from '../shared/types.ts';
import { providerHints, providerName } from '../web/src/util.ts';

// Providers are named by the user, or keep the name they had in the tool they were brought in
// from — so several can carry the same one: a relay set up once per protocol, or the same relay
// kept under one name in Codex, Kimi and opencode. Wherever they are listed together (the model
// picker, the settings' drop-downs), the ones that share a name must still be told apart.

const p = (id: string, name: string, type: Provider['type'], baseUrl?: string) => ({ id, name, type, baseUrl });

test('a name of its own needs nothing added', () => {
  const list = [p('a', 'foxrouter', 'openai-responses', 'https://api.foxrouter.org/v1'), p('b', 'moi', 'openai-responses', 'https://oai.example.com/v1')];
  const hints = providerHints(list);
  assert.equal(hints.size, 0);
  assert.equal(providerName(list[0], hints), 'foxrouter');
});

test('the same name twice: each says its protocol and its address', () => {
  // The shape of a real imported list: one relay under three protocols and addresses.
  const list = [
    p('1', 'wdlink', 'openai-responses', 'https://wdlink.xyz/v1'),
    p('2', 'wdlink-kimi', 'openai-responses', 'https://wdlink.xyz/v1'),
    p('3', 'wdlink', 'openai-responses', 'http://23.94.223.140:8080/v1'),
    p('4', 'wdlink', 'openai-chat', 'https://wdlink.xyz/v1'),
    p('5', 'hzapi', 'anthropic', 'https://api.hzapi.vip'),
    p('6', 'hzapi', 'openai-responses', 'https://api.hzapi.vip/v1'),
  ];
  const hints = providerHints(list);
  assert.deepEqual(Object.fromEntries(hints), {
    1: 'Responses · wdlink.xyz',
    3: 'Responses · 23.94.223.140:8080',
    4: 'Chat Completions · wdlink.xyz',
    5: 'Anthropic · api.hzapi.vip',
    6: 'Responses · api.hzapi.vip',
  });
  // What is shown is different for every one of them; the one with its own name is left alone.
  const shown = list.map((x) => providerName(x, hints));
  assert.equal(new Set(shown).size, list.length);
  assert.equal(shown[1], 'wdlink-kimi');
  assert.equal(shown[0], 'wdlink (Responses · wdlink.xyz)');
});

test('same name, protocol and address (one relay, two keys): the tool each was set up for, or its place', () => {
  // A relay with one key for its GPT models (set up for Codex) and another for DeepSeek (for dsh).
  const twins = [
    { ...p('1', 'hzapi', 'anthropic', 'https://api.hzapi.vip'), sourceRef: 'claude+claude-desktop' },
    { ...p('2', 'hzapi', 'openai-responses', 'https://api.hzapi.vip/v1'), sourceRef: 'codex' },
    { ...p('3', 'hzapi', 'openai-responses', 'https://api.hzapi.vip'), sourceRef: 'dsh' },
  ];
  assert.deepEqual(Object.fromEntries(providerHints(twins)), {
    1: 'Anthropic · api.hzapi.vip',
    2: 'Responses · api.hzapi.vip · Codex',
    3: 'Responses · api.hzapi.vip · DeepSeek Harness',
  });
  // Made by hand, or from the same tool twice: nothing else to go by than their order.
  const byHand = [p('a', 'relay', 'openai-chat', 'https://r.example/v1'), p('b', 'relay', 'openai-chat', 'https://r.example/v1')];
  assert.deepEqual(Object.fromEntries(providerHints(byHand)), { a: 'Chat Completions · r.example · #1', b: 'Chat Completions · r.example · #2' });
});

test('an outside client has no address, and an address typed wrongly is not shown as one', () => {
  const hints = providerHints([p('a', 'Work', 'codex'), p('b', 'Work', 'claude-code'), p('c', 'Work', 'openai-chat', 'not a url')]);
  assert.deepEqual(Object.fromEntries(hints), { a: 'Codex CLI', b: 'Claude Code', c: 'Chat Completions' });
});
