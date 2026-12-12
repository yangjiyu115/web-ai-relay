# Third-Party Notices

This project builds on and depends on the following open-source software.

## ai-browser-bridge

- **Project**: [YosefHayim/ai-browser-bridge](https://github.com/YosefHayim/ai-browser-bridge)
- **Version**: `0.10.0`
- **License**: MIT License
- **Usage in `web-ai-relay`**:
  - Declared as an npm dependency in `package.json` (`"ai-browser-bridge": "0.10.0"`).
  - Upstream bundled `dist/` files are **not** vendored in this repository; users install `ai-browser-bridge@0.10.0` from npm and apply the small, reviewable local patches in `patches/ai-browser-bridge-0.10.0/` via `scripts/apply-patches.mjs`.
  - These patches add Chinese/English Gemini selector support, Gemini model/reasoning picker verification, safe blank-SPA new-chat initialization, and silent read-only `conversations` / `thread` access.

```text
MIT License

Copyright (c) YosefHayim and ai-browser-bridge contributors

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

## playwright-core

- **Project**: [microsoft/playwright](https://github.com/microsoft/playwright)
- **Version**: `1.65.0`
- **License**: Apache-2.0 License
- **Usage in `web-ai-relay`**:
  - Used via CDP (`chromium.connectOverCDP`) by `providers/gemini/gemini-media.mjs` and `diagnostics/gemini-dom-probe.mjs`, matching upstream `ai-browser-bridge`.
