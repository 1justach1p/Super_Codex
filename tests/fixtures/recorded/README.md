# Recorded API responses

These files are recordings of what vendors' own APIs answered. They are copied unmodified from
two open-source projects that keep them for their own replay tests, and are used here to check
that the built-in engine reads real model output correctly — not output written by us to match
our own parser. `tests/recorded-responses.test.ts` plays them back.

| Folder | From | License | What |
|---|---|---|---|
| `gemini-cli/` | <https://github.com/google-gemini/gemini-cli>, `integration-tests/*.responses` (`main`, 2026-11-20) | Apache-2.0, Copyright Google LLC | What the Gemini API answered to each request of a Gemini CLI session: text, thoughts, tool calls with thought signatures, empty answers, a malformed function call, usage figures. One JSON object per line: `{ "method", "response" }`, where `response` is the list of streamed chunks. |
| `ai-sdk/google-*` | <https://github.com/vercel/ai>, `packages/google/src/__fixtures__/` (`main`, 2026-11-20) | Apache-2.0, Copyright 2023 Vercel, Inc. | Captured `streamGenerateContent` chunks (one per line) of Gemini 2.5 and Gemini 3: text, reasoning, a signed tool call, tool-call arguments streamed in pieces; and a 429 error body with its `RetryInfo`. |
| `ai-sdk/xai-*` | <https://github.com/vercel/ai>, `packages/xai/src/__fixtures__/` and `packages/xai/src/responses/__fixtures__/` (`main`, 2026-11-20) | Apache-2.0, Copyright 2023 Vercel, Inc. | Captured streams of xAI's Grok: Chat Completions (reasoning, text, a tool call, usage with the cost xAI reports) and the Responses API (reasoning summary, text, xAI's own web search with citations). |

The Apache License 2.0 is at <https://www.apache.org/licenses/LICENSE-2.0>.

To refresh a file, download it again from the path above; nothing here is edited by hand.
