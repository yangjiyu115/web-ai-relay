#!/usr/bin/env node
// Read-only DOM health probe for local 127.0.0.1:<WEB_AI_RELAY_PORT> Gemini tab.
// Zero clicks, zero navigation, zero typing, zero focus changes.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SELECTORS, getConfig, loadChromium } from '../providers/gemini/gemini-media.mjs';

const ALLOWED = /^https:\/\/gemini\.google\.com\/app(?:[/?#]|$)/;

async function main() {
  const cfg = getConfig();
  const cdpUrl = cfg.defaultCdp;
  let browser;
  try {
    const chromium = await loadChromium();
    browser = await chromium.connectOverCDP(cdpUrl, { isLocal: true, noDefaults: true, timeout: 8000 });
    const pages = browser.contexts().flatMap(c => c.pages().filter(p => !p.isClosed() && ALLOWED.test(p.url())));
    const report = { ok: true, cdp: cdpUrl, matchingTabs: pages.length, tabs: [] };
    for (const page of pages) {
      const info = await page.evaluate(s => {
        const vis = e => Boolean(e && e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none');
        const q = sel => [...document.querySelectorAll(sel)];
        const count = sel => {
          const all = q(sel);
          return { total: all.length, visible: all.filter(vis).length };
        };
        const editor = q('rich-textarea .ql-editor, div.ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"], textarea').find(vis);
        const newChat = q('a[aria-label="New chat"], a[aria-label="发起新对话"], a[href="/app"]').find(vis);
        const sendBtns = q('button[aria-label="Send message"], button[aria-label*="Send" i], button[aria-label="发送"]').filter(vis);
        const modelBtns = q('button[data-test-id*="model"], bard-mode-switcher button, [data-test-id="bard-mode-menu-button"], button')
          .filter(e => {
            if (!vis(e)) return false;
            const t = (e.innerText || e.getAttribute('aria-label') || '').trim();
            return /^(?:Auto|Hydrogen|Neon|Carbon|Flash|Pro|Thinking|2\.\d|3\.\d|4\.\d)/i.test(t) && t.length <= 40;
          })
          .map(e => ({ text: (e.innerText || '').trim(), aria: e.getAttribute('aria-label') || null, testId: e.getAttribute('data-test-id') || null }))
          .slice(0, 5);
        const sidebarLinks = q('a[href*="/app/"]').map(a => a.getAttribute('href') || '').filter(h => /^\/app\/[0-9a-zA-Z_-]{8,}$/.test(h));
        const sidebarMenu = q('button[data-test-id="side-nav-menu-button"], button[aria-label="Main menu"], button[aria-label="主菜单"]').filter(vis);
        const users = q(s.user).filter(e => !e.parentElement?.closest(s.user) && vis(e));
        const models = q(s.assistant).filter(e => !e.parentElement?.closest(s.assistant) && !e.closest(s.user) && vis(e));
        const lastModel = models.at(-1) || null;
        const lastModelButtons = lastModel
          ? [...lastModel.querySelectorAll(s.control)].filter(vis).map(e => ({
              tag: e.tagName.toLowerCase(),
              text: (e.textContent || '').trim().slice(0, 40),
              aria: e.getAttribute('aria-label') || null,
              tooltip: e.getAttribute('mattooltip') || e.getAttribute('title') || null,
              hasDownload: e.hasAttribute('download'),
            })).slice(0, 15)
          : [];
        return {
          url: location.href,
          title: document.title,
          readyState: document.readyState,
          selectors: {
            editor: Boolean(editor),
            newChatLink: Boolean(newChat),
            sendButtonVisible: sendBtns.length,
            stopGeneratingVisible: count(s.generating).visible,
            sidebarMenuVisible: sidebarMenu.length,
            sidebarConvLinks: [...new Set(sidebarLinks)].length,
            userTurns: users.length,
            modelTurns: models.length,
            fileRegions: count(s.fileRegion).visible,
            videoRegions: count(s.videoRegion).visible,
          },
          modelButtons: modelBtns,
          topSidebarHrefs: [...new Set(sidebarLinks)].slice(0, 3),
          lastModelVisibleControls: lastModelButtons,
        };
      }, SELECTORS);
      report.tabs.push(info);
    }
    console.log(JSON.stringify(report, null, 2));
    return 0;
  } catch (e) {
    console.log(JSON.stringify({ ok: false, cdp: cdpUrl, error: String(e.message || e) }, null, 2));
    return 1;
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

export { main };
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
