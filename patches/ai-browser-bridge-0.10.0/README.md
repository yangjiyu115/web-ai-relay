# web-ai-relay v0.1.2 patches for `ai-browser-bridge@0.10.0`

`web-ai-relay` depends on upstream [`YosefHayim/ai-browser-bridge`](https://github.com/YosefHayim/ai-browser-bridge) (`0.10.0`, MIT) via `package.json` instead of vendoring upstream's bundled `dist/` output.

Run `node scripts/apply-patches.mjs` (or `npm run apply-patches`) after `npm install` to apply the active patch stack idempotently.

## Active Patch Stack (Applied in Order)

1. **`gemini-zh-selectors.patch`** (`dist/reply-listener-BUDa3EYt.mjs`)
   - Adds Chinese & English Gemini DOM selectors (composer, send, stop, New chat, upload/tools).
   - Adds safe blank-SPA initialization (`openGeminiFreshPage`) without stealing window focus (`bringToFront` removed) and tab reuse (`findOrOpenGeminiPage`).
   - Adds Gemini model (`auto` / `hydrogen` / `neon` / `carbon`) and Thinking level (`low` / `medium` / `high`) picker support with pre-send and post-reply verification.
   - Supersedes `gemini-item129.patch`.
2. **`gemini-phase0-silent-list.patch`** (`dist/reply-listener-BUDa3EYt.mjs`)
   - Adds `findOpenGeminiReadPage()` so `conversations` and `thread` read from the sole open Gemini tab without opening, focusing, or mutating `lastPage`.
3. **`main-gemini-model-out.patch`** (`dist/main.mjs`)
   - Surfaces `model`, `modelBefore`, `modelAfter`, and `modelConfirmed` in Gemini `--json` / `--out` output and documents Gemini Thinking level in `--reasoning` help text.
4. **`gemini-attempt-hooks.patch`** (`dist/reply-listener-BUDa3EYt.mjs`)
   - Guards relay requests before dispatching to the hold and passes an attempt ID for the read-only snapshot on the selected page before send.
5. **`main-relay-guard-exit.patch`** (`dist/main.mjs`)
   - Reports relay guard refusals with exit code `4`.
6. **`gemini-attachment-and-recovery-v012.patch`** (`dist/reply-listener-BUDa3EYt.mjs`)
   - Captures the selected conversation before tool changes, verifies the current attachment batch, and delegates the single attachment click and receipt check to the relay.
   - Retains the editor Enter path for text. Both paths claim the same durable send state before issuing a gesture.
   - Applies after the five existing patches on a fresh install or a v0.1.1 upgrade. Restart the runtime's bridge `hold` process after applying it so the new code is loaded.

## Superseded Baseline Reference

- **`gemini-item129.patch`** (`dist/reply-listener-BUDa3EYt.mjs`)
  - Initial Gemini selector & blank-SPA baseline patch. Kept for auditability and historical reference; fully superseded by `gemini-zh-selectors.patch` and intentionally skipped by `scripts/apply-patches.mjs`.
