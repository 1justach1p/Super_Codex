# Third-party notices

Super Codex includes material from the projects below. Each keeps its own license.

## CC Switch

- Project: <https://github.com/farion1231/cc-switch>
- License: MIT, Copyright (c) 2025 Jason Young
- Copied from the `main` branch as of 2026-11-19.

What comes from it:

| Where in this repository | What |
|---|---|
| `server/providers/ccswitch/` | The provider preset catalogue (vendor endpoints, default models, key pages), vendored with small edits so it loads under Node's type stripping. Affiliate and tracking parameters were removed from the links; presets that depend on CC Switch's own OAuth proxies were left out. |
| `server/providers/` (speed test, model listing, connectivity check, deep links, template values) | Logic ported from its Rust services and TypeScript helpers. |
| `web/src/components/settings/provider/`, `web/public/provider-icons/` | The add/edit provider flow, re-implemented with this project's components, and the provider icons. The icons are the trademarks of their respective owners and are used only to identify those services. |
| `server/importers/` | Knowledge of where other harnesses keep their conversation logs and how the records are shaped, ported from its session manager. |

The full license text is in [`server/providers/ccswitch/LICENSE`](server/providers/ccswitch/LICENSE):

```
MIT License

Copyright (c) 2025 Jason Young

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Recorded API responses (tests only)

- `tests/fixtures/recorded/gemini-cli/`: recorded Gemini API responses from Gemini CLI, <https://github.com/google-gemini/gemini-cli> (`integration-tests/*.responses`). License: Apache-2.0, Copyright Google LLC.
- `tests/fixtures/recorded/ai-sdk/`: captured Gemini and xAI Grok streams from the AI SDK, <https://github.com/vercel/ai> (`packages/google/src/__fixtures__/`, `packages/xai/src/__fixtures__/`, `packages/xai/src/responses/__fixtures__/`). License: Apache-2.0, Copyright 2023 Vercel, Inc.

Copied unmodified from the `main` branches as of 2026-11-20 and used only by the test suite, to check the built-in engine against real model output (see `tests/fixtures/recorded/README.md`). The Apache License 2.0: <https://www.apache.org/licenses/LICENSE-2.0>.

How Gemini CLI classifies quota errors and treats empty or malformed model answers (`packages/core/src/utils/googleQuotaErrors.ts`, `packages/core/src/core/geminiChat.ts`) was read to give Gemini models the same treatment in `server/engines/native/protocols/gemini.ts` and `server/engines/native/engine.ts`; the rules were re-implemented, no code was copied.

## Runtime dependencies

Installed through npm and not copied into this repository; see each package for its license: `@anthropic-ai/sdk`, `@anthropic-ai/claude-agent-sdk`, `@openai/codex`, `diff`, `iconv-lite`, `qrcode`, `sharp` (optional; its prebuilt package carries libvips, LGPL-3.0), `smol-toml`, `undici`, and for the optional web interface `react`, `zustand`, `marked`, `highlight.js`, `lucide-react`.

The native desktop UI uses the .NET Framework WPF libraries installed with Windows. No separate rendering engine or SDK binaries are distributed.

## WPF typography and motion

`desktop/Fonts` contains regular (400), bold (700) and italic (400) desktop TTF instances of the Latin subset of Atkinson Hyperlegible Next, converted from the existing `web/public/fonts/atkinson-hyperlegible-next` variable WOFF2 files. The copyright notice and SIL Open Font License 1.1 are included in `desktop/Fonts/OFL.txt`. Anthropic fonts are used only when already installed; none are redistributed.

The WPF motion and interaction design is informed by the Open Claude UI reference (`Caho1/open-claude-ui`, revision `c89e1b38cfe49412964b567f762ced95b82ab3a7`), notably `ClaudeMotionPresets.ts`, `SegmentedControl.tsx`, `StatusIndicators.tsx` and `cds-theme.css`. The desktop renderer is native C# and does not depend on React or Framer Motion.

MIT License

Copyright (c) 2026 Caho1

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
