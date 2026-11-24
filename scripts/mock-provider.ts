// Runs the scripted mock provider as a standalone server, for trying the UI without API keys.
//
//   node scripts/mock-provider.ts --port 4999 --delay 20
//
// Then add providers in Super Codex pointing at http://127.0.0.1:4999 (any API key):
//   OpenAI Responses → http://127.0.0.1:4999/v1        model gpt-6.2-sol
//   Chat Completions → http://127.0.0.1:4999/v1        model deepseek-flash / kimi-k3.1-pro
//   Anthropic        → http://127.0.0.1:4999           model claude-opus-5-5
//   Gemini           → http://127.0.0.1:4999           model gemini-3.8-flash
//
// Message keywords: "[plain]" answers directly, "[fail]" runs a failing command,
// "[slow]" runs a 30-second command; anything else runs the three-step demo
// (shell command → write mock-output.txt → read it → final answer).

import { startMock } from '../tests/mock-provider.ts';

const args = process.argv.slice(2);
const arg = (name: string, fallback: number) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : fallback;
};

const mock = await startMock({ port: arg('port', 4999), delay: arg('delay', 20) });
console.log(`Mock provider listening on ${mock.url}`);
process.on('SIGINT', () => void mock.close().then(() => process.exit(0)));
