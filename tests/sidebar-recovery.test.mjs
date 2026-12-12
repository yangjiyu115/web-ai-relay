#!/usr/bin/env node
// Offline tests for Gemini check command:
// - Bare /app reload sidebar auto-recovery hit (stays on recovered chat)
// - Bare /app reload sidebar miss (returns to bare /app + PROMPT_MISSING)
// - Collapsed sidebar menu expansion (clicks side-nav-menu-button then recovers)
// - 60s idle warmup (--reload-if-idle) skip on recent / draft / generating
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { options, execute } from '../providers/gemini/gemini-media.mjs';

const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'web-ai-relay-sidebar-test-'));

function makeMockPage({
  initialUrl,
  pagesByUrl,
  sidebarLinksInitial = [],
  sidebarLinksAfterMenu = [],
  hasDraft = false,
  generating = false,
  hasMediaControls = [],
}) {
  let currentUrl = initialUrl;
  let menuExpanded = false;
  let reloadCount = 0;
  let menuClicks = 0;
  const visited = [initialUrl];

  const getPageState = () => pagesByUrl[currentUrl] || {
    generating,
    userTurns: 0,
    modelTurns: 0,
    lastUserText: '',
    recentUserTexts: [],
    replyAfterLastUser: false,
    lastReplyText: '',
  };

  const page = {
    url: () => currentUrl,
    isClosed: () => false,
    reload: async () => { reloadCount += 1; },
    goto: async href => {
      currentUrl = href;
      visited.push(href);
    },
    evaluate: async fn => {
      const src = fn.toString();
      // 1. hydrate readiness check
      if (src.includes('hasEditor') && src.includes('hasTurns')) {
        return true;
      }
      // 2. --reload-if-idle pre-check
      if (src.includes('hasDraft')) {
        return { isGen: getPageState().generating, hasDraft };
      }
      // 3. takeSnap
      if (src.includes('replyAfterLastUser')) {
        return getPageState();
      }
      // 4. collectSidebar
      if (src.includes('data-sidebar-conv')) {
        return menuExpanded ? sidebarLinksAfterMenu : sidebarLinksInitial;
      }
      // 5. collapsed sidebar menu button click
      if (src.includes('side-nav-menu-button')) {
        menuClicks += 1;
        menuExpanded = true;
        return undefined;
      }
      throw new Error('Unexpected page.evaluate call in test mock: ' + src.slice(0, 120));
    },
    evaluateHandle: async () => {
      if (!hasMediaControls.length) {
        return { asElement: () => null, dispose: async () => {} };
      }
      return {
        asElement() { return this; },
        dispose: async () => {},
        evaluate: async (_fn, arg) => arg.label instanceof RegExp
          ? undefined
          : { controls: hasMediaControls, images: [] },
        $$: async () => [],
      };
    },
  };

  const context = { pages: () => [page] };
  const browser = { contexts: () => [context], close: async () => {} };
  return {
    get reloadCount() { return reloadCount; },
    get menuClicks() { return menuClicks; },
    get visited() { return visited; },
    deps: {
      connect: async () => browser,
      hold: async () => ({ active: 0 }),
      hydrateSettleMs: 5,
      pollIntervalMs: 5,
      sidebarWaitMs: 50,
      menuTriggerRemainingMs: 25,
    },
  };
}

async function makeCheckOpts(name, extraArgs = [], env = {}) {
  const dir = path.join(temp, name);
  const state = path.join(dir, 'state');
  await fs.mkdir(dir, { mode: 0o700 });
  await fs.mkdir(state, { mode: 0o700 });
  // Use custom test port so allowed regex can match https://gemini.google.com/app via production default
  const relayHome = dir;
  const o = options(
    ['check', '--json', ...extraArgs],
    { WEB_AI_RELAY_HOME: relayHome, WEB_AI_RELAY_PORT: '9333', ...env }
  );
  return o;
}

try {
  // 1. Bare /app reload -> sidebar hit -> stays on recovered chat + REPLIED + hasMedia
  {
    const convUrl = 'https://gemini.google.com/app/conv-demo-hit01';
    const mock = makeMockPage({
      initialUrl: 'https://gemini.google.com/app',
      sidebarLinksInitial: [convUrl],
      pagesByUrl: {
        'https://gemini.google.com/app': {
          generating: false,
          userTurns: 0,
          modelTurns: 0,
          lastUserText: '',
          recentUserTexts: [],
          replyAfterLastUser: false,
          lastReplyText: '',
        },
        [convUrl]: {
          generating: false,
          userTurns: 1,
          modelTurns: 1,
          lastUserText: 'Summarize the macOS relay architecture in 3 bullets',
          recentUserTexts: ['Summarize the macOS relay architecture in 3 bullets'],
          replyAfterLastUser: true,
          lastReplyText: '1. Isolated Chrome\n2. Loopback CDP\n3. Official download pipeline',
        },
      },
      hasMediaControls: [
        { index: 0, label: 'Download image', visible: true, kind: 'image', action: 'click', natural: { width: 1024, height: 1024 } },
      ],
    });
    const o = await makeCheckOpts('sidebar-hit', ['--reload', '--expected-prompt', 'Summarize the macOS relay']);
    const res = await execute(o, mock.deps);
    assert.equal(res.ok, true);
    assert.equal(res.code, 'CHECK_OK');
    assert.equal(res.state, 'REPLIED');
    assert.equal(res.reloaded, true);
    assert.equal(res.promptFound, true);
    assert.equal(res.recoveredFromSidebar, true);
    assert.equal(res.sidebarChecked, 1);
    assert.equal(res.conversationUrl, convUrl);
    assert.equal(res.hasMedia.image, true);
    assert.equal(res.hasMedia.file, false);
    assert.equal(mock.reloadCount, 1);
    assert.deepEqual(mock.visited, ['https://gemini.google.com/app', convUrl]);
  }

  // 2. Bare /app reload -> sidebar miss -> navigates back to bare /app + PROMPT_MISSING
  {
    const c1 = 'https://gemini.google.com/app/conv-demo-old01';
    const c2 = 'https://gemini.google.com/app/conv-demo-old02';
    const mock = makeMockPage({
      initialUrl: 'https://gemini.google.com/app',
      sidebarLinksInitial: [c1, c2],
      pagesByUrl: {
        'https://gemini.google.com/app': {
          generating: false,
          userTurns: 0,
          modelTurns: 0,
          lastUserText: '',
          recentUserTexts: [],
          replyAfterLastUser: false,
          lastReplyText: '',
        },
        [c1]: {
          generating: false,
          userTurns: 1,
          modelTurns: 1,
          lastUserText: 'Unrelated older chat 1',
          recentUserTexts: ['Unrelated older chat 1'],
          replyAfterLastUser: true,
          lastReplyText: 'Old answer 1',
        },
        [c2]: {
          generating: false,
          userTurns: 1,
          modelTurns: 1,
          lastUserText: 'Unrelated older chat 2',
          recentUserTexts: ['Unrelated older chat 2'],
          replyAfterLastUser: true,
          lastReplyText: 'Old answer 2',
        },
      },
    });
    const o = await makeCheckOpts('sidebar-miss', ['--reload', '--expected-prompt', 'Brand new missing prompt']);
    const res = await execute(o, mock.deps);
    assert.equal(res.ok, true);
    assert.equal(res.state, 'PROMPT_MISSING');
    assert.equal(res.promptFound, false);
    assert.equal(res.recoveredFromSidebar, false);
    assert.equal(res.sidebarChecked, 2);
    assert.equal(res.conversationUrl, 'https://gemini.google.com/app');
    assert.deepEqual(mock.visited, ['https://gemini.google.com/app', c1, c2, 'https://gemini.google.com/app']);
  }

  // 3. Collapsed sidebar menu -> clicks expand button -> discovers candidate -> recovers
  {
    const convUrl = 'https://gemini.google.com/app/conv-demo-collapsed01';
    const mock = makeMockPage({
      initialUrl: 'https://gemini.google.com/app',
      sidebarLinksInitial: [],
      sidebarLinksAfterMenu: [convUrl],
      pagesByUrl: {
        'https://gemini.google.com/app': {
          generating: false,
          userTurns: 0,
          modelTurns: 0,
          lastUserText: '',
          recentUserTexts: [],
          replyAfterLastUser: false,
          lastReplyText: '',
        },
        [convUrl]: {
          generating: false,
          userTurns: 1,
          modelTurns: 1,
          lastUserText: 'Collapsed menu recovery prompt',
          recentUserTexts: ['Collapsed menu recovery prompt'],
          replyAfterLastUser: true,
          lastReplyText: 'Recovered after expanding sidebar menu.',
        },
      },
    });
    const o = await makeCheckOpts('sidebar-collapsed', ['--reload', '--expected-prompt', 'Collapsed menu recovery']);
    const res = await execute(o, mock.deps);
    assert.equal(res.ok, true);
    assert.equal(res.state, 'REPLIED');
    assert.equal(res.recoveredFromSidebar, true);
    assert.equal(res.sidebarChecked, 1);
    assert.equal(res.conversationUrl, convUrl);
    assert.equal(mock.menuClicks, 1);
  }

  // 4. 60s idle warmup (--reload-if-idle 60): recent skip, stale reload, draft skip, generating skip
  {
    const chatUrl = 'https://gemini.google.com/app/conv-demo-idle01';
    const baseState = {
      [chatUrl]: {
        generating: false,
        userTurns: 1,
        modelTurns: 1,
        lastUserText: 'Ping',
        recentUserTexts: ['Ping'],
        replyAfterLastUser: true,
        lastReplyText: 'Pong',
      },
    };

    // 4a. Recent (10s ago) -> no reload
    const oRecent = await makeCheckOpts('idle-recent', ['--reload-if-idle', '60']);
    await fs.writeFile(path.join(oRecent.state, 'last-used.json'), JSON.stringify({ ts: Date.now() - 10_000, url: chatUrl }));
    const mRecent = makeMockPage({ initialUrl: chatUrl, pagesByUrl: baseState });
    const rRecent = await execute(oRecent, mRecent.deps);
    assert.equal(rRecent.ok, true);
    assert.equal(rRecent.reloaded, false);
    assert.equal(mRecent.reloadCount, 0);

    // 4b. Stale (120s ago) -> reloads
    const oStale = await makeCheckOpts('idle-stale', ['--reload-if-idle', '60']);
    await fs.writeFile(path.join(oStale.state, 'last-used.json'), JSON.stringify({ ts: Date.now() - 120_000, url: chatUrl }));
    const mStale = makeMockPage({ initialUrl: chatUrl, pagesByUrl: baseState });
    const rStale = await execute(oStale, mStale.deps);
    assert.equal(rStale.ok, true);
    assert.equal(rStale.reloaded, true);
    assert.equal(mStale.reloadCount, 1);

    // 4c. Stale + draft present -> skips reload
    const oDraft = await makeCheckOpts('idle-draft', ['--reload-if-idle', '60']);
    await fs.writeFile(path.join(oDraft.state, 'last-used.json'), JSON.stringify({ ts: Date.now() - 120_000, url: chatUrl }));
    const mDraft = makeMockPage({ initialUrl: chatUrl, pagesByUrl: baseState, hasDraft: true });
    const rDraft = await execute(oDraft, mDraft.deps);
    assert.equal(rDraft.ok, true);
    assert.equal(rDraft.reloaded, false);
    assert.equal(rDraft.skippedReloadReason, 'draft_present');
    assert.equal(mDraft.reloadCount, 0);

    // 4d. Stale + generating -> skips reload & reports STILL_GENERATING
    const oGen = await makeCheckOpts('idle-gen', ['--reload-if-idle', '60']);
    await fs.writeFile(path.join(oGen.state, 'last-used.json'), JSON.stringify({ ts: Date.now() - 120_000, url: chatUrl }));
    const mGen = makeMockPage({
      initialUrl: chatUrl,
      pagesByUrl: {
        [chatUrl]: {
          generating: true,
          userTurns: 1,
          modelTurns: 1,
          lastUserText: 'Working...',
          recentUserTexts: ['Working...'],
          replyAfterLastUser: true,
          lastReplyText: '',
        },
      },
    });
    const rGen = await execute(oGen, mGen.deps);
    assert.equal(rGen.ok, true);
    assert.equal(rGen.reloaded, false);
    assert.equal(rGen.skippedReloadReason, 'generating');
    assert.equal(rGen.state, 'STILL_GENERATING');
    assert.equal(mGen.reloadCount, 0);
  }

  console.log('PASS sidebar-recovery.test.mjs (bare /app hit, miss + return, collapsed menu expand, 60s idle warmup & skip guards).');
} finally {
  await fs.rm(temp, { recursive: true, force: true });
}
