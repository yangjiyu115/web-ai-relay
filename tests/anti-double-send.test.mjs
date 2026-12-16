import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import vm from 'node:vm';
import { execute, geminiDraftPresent, guardGeminiAsk, options, recordGeminiBaseline, sendGeminiAttachmentPrompt, uploadGeminiAttachments } from '../providers/gemini/gemini-media.mjs';
import { APP, MAX_RELOADS, anchorIndex, boundIndex, matchesPrompt, promptHash, readGeminiDOM } from '../providers/gemini/gemini-recovery.mjs';

const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'web-ai-relay-recovery-'));
after(() => fs.rm(temp, { recursive: true, force: true }));
const endpoint = 'http://127.0.0.1:9467';
const prompt = 'Explain how a careful relay avoids duplicate messages';
const priorText = 'Previous question kept in the conversation window';
const priorUrl = `${APP}/fixture-prior-chat`;
const freshUrl = `${APP}/fixture-fresh-chat`;
const laterUrl = `${APP}/fixture-later-chat`;
const oldUrls = Array.from({ length: 7 }, (_, i) => `${APP}/fixture-old-chat-${i}`);
const media = (image = false) => ({ image, file: false, video: false });
const turn = (text, replyText, hasMedia = media(), key = null) => ({
  key, texts: [text], reply: replyText === undefined ? null : { replyText, hasMedia },
});
const prior = () => turn(priorText, 'Previous answer', media(true), 'prior-turn');

function mockPage(initialUrl, sample, opts = {}) {
  let url = initialUrl;
  let now = 0;
  let lastNav = 0;
  let reloaded = 0;
  let submitted = 0;
  let reads = 0;
  let menuExpanded = false;
  let visibility = opts.visibility ?? 'visible', activations = 0;
  const visited = [];
  const sleeps = [];
  const page = {
    url: () => url,
    isClosed: () => false,
    async bringToFront() {
      activations++;
      visibility = 'visible';
    },
    async reload() {
      reloaded++;
      lastNav = now;
      if (opts.afterReloadUrl) url = opts.afterReloadUrl;
    },
    async goto(next) {
      visited.push(next);
      if (opts.navError === next) throw new Error('Mock navigation failure');
      url = next;
      lastNav = now;
    },
    async evaluate(fn, arg) {
      if (fn.name === 'readTabVisibility') return visibility;
      if (fn.toString().includes('side-nav-menu-button')) {
        menuExpanded = true;
        return;
      }
      assert.equal(fn.name, 'readGeminiDOM');
      reads++;
      const s = {
        url, gate: null, editorReady: true, generating: false, drafts: [], hasDraftAttachment: false,
        pendingUpload: false, turns: [], modelTurns: 0, orphanReply: null, links: oldUrls, sendReady: true,
        historyDisabled: false, emptyHistory: false,
        ...sample({ url, elapsed: now - lastNav, now, reloaded, menuExpanded }),
      };
      s.historyKey = JSON.stringify([url, s.turns.map(t => [t.key, t.texts])]);
      s.draftProof = JSON.stringify([s.historyKey, s.drafts, s.hasDraftAttachment]);
      if (arg.submitProof !== undefined) {
        if (s.gate || s.generating || s.draftProof !== arg.submitProof) return false;
        submitted++;
        return true;
      }
      return s;
    },
    async evaluateHandle() { return { asElement: () => null, dispose: async () => {} }; },
  };
  const browser = { contexts: () => [{ pages: () => [page] }], close: async () => {} };
  return {
    page, visited, sleeps,
    get submitted() { return submitted; },
    get reloaded() { return reloaded; },
    get reads() { return reads; },
    get activations() { return activations; },
    deps: {
      connect: async port => { assert.equal(port, endpoint); return browser; },
      hold: async () => ({ active: 0 }),
      now: () => now,
      sleep: async ms => { now += ms; sleeps.push(ms); },
    },
  };
}

let nextCase = 0;
async function runtime(t) {
  const home = path.join(temp, `case-${++nextCase}`);
  const saved = { home: process.env.WEB_AI_RELAY_HOME, port: process.env.WEB_AI_RELAY_PORT };
  process.env.WEB_AI_RELAY_HOME = home;
  process.env.WEB_AI_RELAY_PORT = '9467';
  t.after(() => {
    if (saved.home === undefined) delete process.env.WEB_AI_RELAY_HOME;
    else process.env.WEB_AI_RELAY_HOME = saved.home;
    if (saved.port === undefined) delete process.env.WEB_AI_RELAY_PORT;
    else process.env.WEB_AI_RELAY_PORT = saved.port;
  });
  const request = (startNew = false, text = prompt) => ({
    prompt: text, limits: { startNew, cdpUrl: endpoint }, target: { model: 'neon', reasoning: 'high' },
  });
  const check = (m, ...args) => execute(options(['check', ...args]), m.deps);
  const init = async ({ isNew = false, text = prompt, baseline } = {}) => {
    const ask = request(isNew, text);
    const id = await guardGeminiAsk(ask);
    await recordGeminiBaseline((baseline || mockPage(isNew ? APP : priorUrl, () => ({ turns: isNew ? [] : [prior()] }))).page, id);
    return { ask, id };
  };
  const stateFile = path.join(home, 'state', 'gemini-attempts.json');
  const state = async () => JSON.parse(await fs.readFile(stateFile, 'utf8'));
  const stored = async id => (await state()).attempts.find(a => a.attemptId === id);
  return { check, init, stored, request, home, state, stateFile };
}

const refused = code => e => JSON.parse(e.message).code === `RELAY_${code}`;

test('a keyless duplicated anchor cannot turn an already posted identical prompt into absence', async t => {
  const r = await runtime(t);
  const old = turn(`${prompt}\n\n${prompt}`);
  const { ask } = await r.init({ baseline: mockPage(priorUrl, () => ({ turns: [old] })) });
  const posted = mockPage(priorUrl, () => ({ turns: [old, turn(old.texts[0], 'Already answered')] }));
  const result = await r.check(posted, '--reload');
  assert.equal(result.reason, 'MISSING_ANCHOR');
  assert.equal(result.safeToResend, false);
  await assert.rejects(guardGeminiAsk(ask, posted.deps), refused('RESEND_NOT_VERIFIED'));
});

test('a legacy record with an old drop proof never authorizes another gesture', async t => {
  const r = await runtime(t);
  const { ask } = await r.init();
  const missing = mockPage(priorUrl, () => ({ turns: [prior()] }));
  assert.equal((await r.check(missing, '--reload')).safeToResend, true);
  const legacy = await r.state();
  delete legacy.attempts[0].submissionMayHaveOccurred;
  await fs.writeFile(r.stateFile, JSON.stringify(legacy));
  await assert.rejects(guardGeminiAsk(ask, missing.deps), refused('SUBMISSION_UNVERIFIED'));
  const result = await r.check(missing, '--reload');
  assert.equal(result.reason, 'SUBMISSION_UNVERIFIED');
  assert.equal(result.safeToResend, false);
});

test('a durable ask claim blocks both retry paths even when the editor still shows its draft', async t => {
  const r = await runtime(t);
  const { ask, id } = await r.init();
  const { claimGeminiSubmission } = await import('../providers/gemini/gemini-media.mjs');
  const late = mockPage(priorUrl, () => ({ turns: [prior()], drafts: [prompt] }));
  const claims = await Promise.allSettled([
    claimGeminiSubmission(late.page, id), claimGeminiSubmission(late.page, id),
  ]);
  assert.equal(claims.filter(r => r.status === 'fulfilled').length, 1);
  assert.ok(refused('SUBMISSION_UNVERIFIED')(claims.find(r => r.status === 'rejected').reason));
  assert.equal((await r.stored(id)).submissionMayHaveOccurred, true);
  const check = await r.check(late, '--reload');
  assert.equal(check.reason, 'SUBMISSION_UNVERIFIED');
  assert.equal(check.safeToResend, false);
  assert.equal(check.recommendedAction, null);
  assert.equal(late.reloaded, 0);
  assert.equal((await execute(options(['submit-draft']), late.deps)).code, 'SUBMISSION_UNVERIFIED');
  await assert.rejects(guardGeminiAsk(ask, late.deps), refused('SUBMISSION_UNVERIFIED'));
  assert.equal(late.submitted, 0);
  const reply = mockPage(priorUrl, () => ({ turns: [prior(), turn(prompt, 'Arrived later')] }));
  assert.equal((await r.check(reply)).lastReplyText, 'Arrived later');
});

test('media reset clears only unused resend reservations for its own endpoint', async t => {
  const r = await runtime(t);
  const { ask, id } = await r.init();
  const missing = mockPage(priorUrl, () => ({ turns: [prior()] }));
  assert.equal((await r.check(missing, '--reload')).safeToResend, true);
  await guardGeminiAsk(ask, missing.deps);
  const data = await r.state();
  const locked = data.attempts[0];
  const otherEndpoint = 'http://127.0.0.1:9468';
  const protectedRecords = [
    { ...locked, attemptId: 'fixture-send-claimed', submissionMayHaveOccurred: true },
    { ...locked, attemptId: 'fixture-confirmed', serverConfirmed: true },
    { ...locked, attemptId: 'fixture-observed', observedConversationId: 'fixture-observed-chat' },
    { ...locked, attemptId: 'fixture-legacy' },
    { ...locked, attemptId: 'fixture-other-endpoint', cdp: otherEndpoint },
    { ...locked, attemptId: 'fixture-unused-quota', resendCount: 0 },
  ];
  delete protectedRecords[3].submissionMayHaveOccurred;
  for (const saved of protectedRecords) {
    saved.prompt = saved.attemptId;
    saved.promptHash = promptHash(saved.prompt);
  }
  data.attempts.push(...protectedRecords);
  data.active[otherEndpoint] = 'fixture-other-endpoint';
  await fs.writeFile(r.stateFile, JSON.stringify(data));
  const calls = [];
  const reset = await execute(options(['reset', '--json']), {
    ...missing.deps,
    connect: async () => ({
      newBrowserCDPSession: async () => ({
        async send(method, params) { calls.push([method, params]); },
        async detach() {},
      }),
      async close() {},
    }),
  });
  assert.equal(reset.code, 'RESET_OK');
  assert.deepEqual(calls, [['Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: false }]]);
  const afterReset = await r.state();
  assert.equal(await r.stored(id), undefined);
  assert.deepEqual(afterReset.attempts, protectedRecords);
  assert.deepEqual(afterReset.active, { [otherEndpoint]: 'fixture-other-endpoint' });
  assert.notEqual(await guardGeminiAsk(ask), id);
});

test('new chat waits past old sidebar items and inspects every new ID until the prompt matches', async t => {
  const r = await runtime(t);
  const { id } = await r.init({ isNew: true });
  const others = [`${APP}/fixture-other-chat-one`, `${APP}/fixture-other-chat-two`];
  const m = mockPage(APP, ({ url, reloaded, elapsed }) => {
    if (url === APP) return { links: reloaded && elapsed >= 2300 ? [...others, freshUrl, ...oldUrls] : oldUrls };
    return { turns: url === freshUrl ? [turn(prompt, 'Fresh reply')] : [turn('Different question', 'Different answer')] };
  });
  const result = await r.check(m, '--reload');
  assert.equal(result.state, 'REPLIED');
  assert.equal(result.lastReplyText, 'Fresh reply');
  assert.equal(result.recoveredFromSidebar, true);
  assert.equal(result.sidebarChecked, 3);
  assert.deepEqual(m.visited, [...others, freshUrl]);
  assert.equal(result.serverConfirmed, true);
  assert.equal((await r.stored(id)).sidebarBaseline.length, 5);
  assert.equal((await r.stored(id)).sidebarKnownIds.length, 7);
});

test('captures a new conversation URL before reload and follows it back from a bare redirect', async t => {
  const r = await runtime(t);
  const { id, ask } = await r.init({ isNew: true });
  const m = mockPage(freshUrl, () => ({}), { afterReloadUrl: APP });
  const result = await r.check(m, '--reload', '--conversation-url', freshUrl);
  assert.equal(result.state, 'UNCERTAIN');
  assert.equal(result.reason, 'OBSERVED_ID_UNVERIFIED');
  assert.deepEqual(m.visited, [freshUrl]);
  assert.equal(result.conversationUrl, freshUrl);
  assert.equal((await r.stored(id)).observedConversationId, 'fixture-fresh-chat');
  assert.equal((await r.stored(id)).serverConfirmed, false);
  await assert.rejects(guardGeminiAsk(ask, m.deps), refused('OBSERVED_CONVERSATION_EXISTS'));
});

test('bare new-chat drop requires a stable hydrated sidebar and a 2.5 second reread', async t => {
  const r = await runtime(t);
  await r.init({ isNew: true });
  const m = mockPage(APP, () => ({}));
  const result = await r.check(m, '--reload');
  assert.equal(result.state, 'PROMPT_MISSING');
  assert.equal(result.safeToResend, true);
  assert.deepEqual(m.sleeps, [250, 2500]);
  assert.deepEqual(m.visited, []);
});

test('a sidebar missing its baseline anchor expires the hydration budget without a resend', async t => {
  const r = await runtime(t);
  await r.init({ isNew: true });
  const m = mockPage(APP, ({ reloaded }) => ({ links: reloaded ? oldUrls.slice(1) : oldUrls }));
  const result = await r.check(m, '--reload');
  assert.equal(result.reason, 'SIDEBAR_NOT_HYDRATED');
  assert.equal(result.state, 'UNCERTAIN');
  assert.equal(result.safeToResend, false);
  assert.equal(m.sleeps.reduce((total, ms) => total + ms, 0), 9000);
});

test('a collapsed sidebar can hydrate the saved anchor and reveal the new conversation', async t => {
  const r = await runtime(t);
  await r.init({ isNew: true });
  const m = mockPage(APP, ({ url, reloaded, menuExpanded }) => url === APP
    ? { links: !reloaded ? oldUrls : menuExpanded ? [freshUrl, ...oldUrls] : [] }
    : { turns: [turn(prompt, 'Recovered after expanding the sidebar')] });
  const result = await r.check(m, '--reload');
  assert.equal(result.state, 'REPLIED');
  assert.equal(result.recoveredFromSidebar, true);
  assert.deepEqual(m.visited, [freshUrl]);
});

test('navigation failure for a new sidebar ID is surfaced and never converts into a drop', async t => {
  const r = await runtime(t);
  await r.init({ isNew: true });
  const m = mockPage(APP, ({ reloaded }) => ({ links: reloaded ? [freshUrl, ...oldUrls] : oldUrls }), { navError: freshUrl });
  const result = await r.check(m, '--reload');
  assert.equal(result.reason, 'NAV_ERROR');
  assert.equal(result.state, 'UNCERTAIN');
  assert.equal(result.safeToResend, false);
  assert.deepEqual(result.warnings, [{ code: 'NAV_ERROR', conversationUrl: freshUrl }]);
});

test('windowed follow-up history finds a turn hydrated after two seconds using the preceding user text', async t => {
  const r = await runtime(t);
  const earlier = Array.from({ length: 11 }, (_, i) => turn(`Old question ${i}`, `Old reply ${i}`));
  await r.init({ baseline: mockPage(priorUrl, () => ({ turns: [...earlier, prior()] })) });
  const m = mockPage(priorUrl, ({ reloaded, elapsed }) => ({
    turns: reloaded && elapsed >= 2200 ? [prior(), turn(prompt, 'Late reply')] : [prior()],
  }));
  const result = await r.check(m, '--reload', '--expected-prompt', prompt.slice(0, 20));
  assert.equal(result.state, 'REPLIED');
  assert.equal(result.userTurns, 2);
  assert.equal(result.lastReplyText, 'Late reply');
  assert.equal(result.lastUserText, prompt);
  assert.deepEqual(m.sleeps, [2500]);
});

test('a hydrated follow-up drop is safe only after an explicit reload and the stability reread', async t => {
  const r = await runtime(t);
  const { id } = await r.init();
  const m = mockPage(priorUrl, () => ({ turns: [prior()] }));
  const first = await r.check(m);
  assert.equal(first.reason, 'RELOAD_REQUIRED');
  assert.equal(first.safeToResend, false);
  const result = await r.check(m, '--reload');
  assert.equal(result.reason, 'VERIFIED_ABSENCE');
  assert.equal(result.state, 'PROMPT_MISSING');
  assert.equal(result.safeToResend, true);
  assert.deepEqual(m.sleeps, [2500]);
  assert.equal((await r.stored(id)).prevLastUserText, priorText);
});

function element(tag, selectors = [], children = [], fields = {}) {
  const node = {
    nodeType: 1, tagName: tag.toUpperCase(), getClientRects: () => [{}], getAttribute: () => null,
    childNodes: children.map(child => typeof child === 'string'
      ? { nodeType: 3, nodeValue: child, textContent: child } : child),
    matches(selector = '') {
      return selector.split(',').some(part => {
        const rule = part.trim();
        if ([tag, ...selectors].includes(rule)) return true;
        const suffix = ` ${tag}`;
        return rule.endsWith(suffix) && !!this.parentElement?.closest(rule.slice(0, -suffix.length));
      });
    },
    closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector) || null; },
    contains(other) { return this === other || this.childNodes.some(child => child.contains?.(other)); },
    querySelectorAll(selector) {
      return this.childNodes.filter(child => child.nodeType === 1).flatMap(child => [
        ...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector),
      ]);
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    get textContent() { return this.childNodes.map(child => child.textContent).join(''); },
    get innerText() { return this.textContent; },
    compareDocumentPosition(other) { return other.order > this.order ? 4 : 2; },
  };
  Object.defineProperties(node, Object.getOwnPropertyDescriptors(fields));
  node.childNodes.forEach(child => { child.parentElement = node; });
  return node;
}

const readerLabel = text => element('h5', ['.cdk-visually-hidden', '.screen-reader-user-query-label'], [text]);
const line = (...children) => element('p', ['.query-text-line'], children);
const query = (...children) => element('div', ['.query-text'], children);
const userTurn = (...children) => element('user-query', [], children);
const assistantTurn = (...children) => element('model-response', [], children);

function readHistory(nodes, options = {}, url = priorUrl) {
  nodes.forEach((node, index) => { node.order = index; });
  return vm.runInNewContext(`(${readGeminiDOM.toString()})(selectors)`, {
    selectors: { user: 'user-query', assistant: 'model-response', editor: 'editor', ...options },
    document: {
      body: { innerText: '' }, readyState: 'complete',
      querySelectorAll: selector => nodes.flatMap(node => [
        ...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector),
      ]),
    },
    Node: { DOCUMENT_POSITION_FOLLOWING: 4 },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    location: new URL(url),
  });
}

test('real DOM observation reads offscreen paragraphs and binds replies to their user turns', () => {
  const first = userTurn(query(readerLabel('You said Previous question'), line('Previous question')));
  const oldReply = assistantTurn('Previous text', element('generated-image'));
  const offscreen = element('p', ['.query-text-line'], ['ＡＢＣ？“例句”'], { innerText: '' });
  const second = userTurn(query(readerLabel('你说：ＡＢＣ？“例句”'), offscreen));
  const third = userTurn(query(readerLabel('You said: Later question'), line('Later question')));
  const laterReply = assistantTurn('Gemini said\nLater answer');
  const snapshot = readHistory([first, oldReply, second, third, laterReply]);
  assert.equal(snapshot.turns[0].texts[0], 'Previous question');
  assert.equal(snapshot.turns[0].reply.hasMedia.image, true);
  assert.equal(snapshot.turns[1].texts[0], 'ＡＢＣ？“例句”');
  assert.equal(matchesPrompt('ABC? 例句', snapshot.turns[1].texts), true);
  assert.equal(snapshot.turns[1].reply, null);
  assert.equal(snapshot.turns[2].reply.replyText, 'Later answer');
});

test('current text contains all ordered query lines and preserves real repetition without the clipped label', () => {
  const repeated = '正文'.repeat(65);
  const content = query(readerLabel('You said ' + repeated.slice(0, 100) + '…'), line(repeated), line(repeated),
    line('Line break', element('br'), 'kept'));
  const snapshot = readHistory([userTurn(content, element('attachment-card', [], ['fixture.jpg']), element('button', [], ['Edit']))]);
  const texts = [...snapshot.turns[0].texts];
  assert.deepEqual(texts, [`${repeated}\n${repeated}\nLine break\nkept`]);
  assert.equal(matchesPrompt(repeated, texts), false);
});

test('fallback separates author text from controls and keeps a literal introductory phrase', () => {
  const fallback = userTurn(readerLabel('你说：读屏副本'), element('div', [], ['你说原作者是谁']),
    element('button', [], ['Edit']), element('attachment-card', [], ['fixture.jpg']),
    element('user-query-file-preview', [], ['another-fixture.jpg']),
    element('div', ['.query-file-preview'], ['fixture document.pdf']));
  const snapshot = readHistory([fallback]);
  assert.deepEqual([...snapshot.turns[0].texts], ['你说原作者是谁']);
});

const shortPrompt = '短问句';
const shortReply = '已生成示例图片';
const shortQuery = () => query(readerLabel(`You said ${shortPrompt}`),
  element('p', ['.query-text-line', '[aria-hidden="true"]'], [
    element('span', [], [shortPrompt]),
    element('mat-icon', ['[aria-hidden="true"]'], ['edit']),
    element('svg', [], ['SVG label']),
    element('button', [], ['Edit']),
    element('span', ['[hidden]'], ['Hidden text']),
    element('user-query-file-preview', [], ['fixture.png']),
  ]));
const earlierUser = () => userTurn(query(line(priorText)));
const shortImageReply = () => assistantTurn(`Gemini said\n${shortReply}`,
  element('single-image', ['.generated-image'], [element('img', [], [], { naturalWidth: 640, naturalHeight: 800 })]));

test('short Gemini query lines remain the sole prompt text even inside an aria-hidden user root', () => {
  const user = element('user-query', ['[aria-hidden="true"]'], [shortQuery()]);
  const hidden = element('user-query', ['[hidden]'], [query(line('Hidden turn'))]);
  const snapshot = readHistory([earlierUser(), hidden, user, shortImageReply()]);
  assert.equal(snapshot.turns.length, 2);
  assert.deepEqual([...snapshot.turns[1].texts], [shortPrompt]);
  assert.equal(boundIndex({ baselineCaptured: true, preUrl: priorUrl, prevLastUserText: priorText, prompt: shortPrompt }, snapshot), 1);
  assert.equal(snapshot.turns[1].reply.hasMedia.image, true);
});

test('a short image prompt acknowledges one send immediately and media check binds its reply', async t => {
  const r = await runtime(t);
  const file = path.join(r.home, 'fixture.png');
  const ask = r.request(false, shortPrompt);
  const id = await guardGeminiAsk({ ...ask, target: { tools: { filePaths: [file] } } });
  await fs.writeFile(file, 'fixture only');
  const earlier = [earlierUser(), assistantTurn('Previous reply')];
  const sent = [userTurn(shortQuery()), shortImageReply()];
  const attachmentKeys = [], drafts = [];
  const m = mockPage(priorUrl, () => ({
    ...readHistory(m.submitted ? [...earlier, ...sent] : earlier),
    editorReady: true,
    sendReady: true,
    drafts,
    attachmentKeys,
    hasDraftAttachment: attachmentKeys.length > 0,
  }));
  const input = 'input[type="file"]';
  m.page.count = async selector => Number(selector === input);
  m.page.setInputFiles = async () => { attachmentKeys.push('fixture preview'); return true; };
  m.page.fill = async (_selectors, value) => { drafts.push(value); return true; };
  await recordGeminiBaseline(m.page, id);
  await uploadGeminiAttachments(m.page, id, [file], { selector: input }, m.deps);

  // Leave the composer populated and idle so only the posted turn can acknowledge the send.
  await sendGeminiAttachmentPrompt(m.page, id, shortPrompt, m.deps);
  assert.equal(m.submitted, 1);
  assert.deepEqual(m.sleeps, []);
  const checked = await r.check(m, '--expected-prompt', shortPrompt);
  assert.equal(checked.state, 'REPLIED');
  assert.equal(checked.promptFound, true);
  assert.equal(checked.lastUserText, shortPrompt);
  assert.equal(checked.lastReplyText, shortReply);
  assert.equal(checked.hasMedia.image, true);
  assert.equal(checked.safeToResend, false);
});

const previewImage = src => element('img', ['.preview-image'], [], {
  getAttribute: name => ({ src, alt: 'Uploaded image preview' })[name] ?? null,
});
const attachmentComposer = previews => element('input-area-v2', [], [
  element('rich-textarea', [], [element('div', ['rich-textarea .ql-editor'])]),
  element('div', ['.uploader-file-preview-container'], [
    element('div', ['.attachment-preview-wrapper'], previews),
  ]),
]);

test('Gemini waits for its spinner and verifies two same-alt previews with distinct blob sources', async t => {
  const r = await runtime(t);
  const files = ['first.jpg', 'second.jpg'].map(file => path.join(r.home, file));
  const ask = r.request();
  const id = await guardGeminiAsk({ ...ask, target: { tools: { filePaths: files } } });
  await Promise.all(files.map(file => fs.writeFile(file, 'fixture only')));
  const previews = [], readings = [], uploadTimes = [];
  const user = userTurn(query(line(priorText)));
  let spinner = null, now = 0;
  const page = {
    url: () => priorUrl,
    count: async selector => Number(selector === 'input[type="file"]'),
    async setInputFiles(_selector, [file]) {
      assert.equal(spinner, null);
      assert.equal(file, files[previews.length]);
      const index = previews.length;
      uploadTimes.push(now);
      spinner = index ? element('div', ['.mat-mdc-progress-spinner']) : element('mat-progress-spinner');
      previews.push(element('uploader-file-preview', [], [
        element('div', ['.file-preview-container'], [
          element('div', ['.new-file-preview-container'], [
            element('button', ['.preview-image-button'], [previewImage(`blob:fixture-photo-${index}`)]),
            element('button', ['button.cancel-button']),
          ]),
        ]),
      ]));
      return true;
    },
    async evaluate(fn, selectors) {
      if (fn.name === 'readTabVisibility') return 'visible';
      assert.equal(fn, readGeminiDOM);
      const composer = attachmentComposer([...previews, ...(spinner ? [spinner] : [])]);
      const result = readHistory([user, composer], selectors);
      readings.push({ pending: result.pendingUpload, keys: [...result.attachmentKeys] });
      return result;
    },
  };
  const menu = {
    selector: 'input[type="file"]',
    isOpen: () => assert.fail('The resident file input needs no tools menu'),
    toggle: () => assert.fail('The resident file input needs no tools menu'),
  };
  await recordGeminiBaseline(page, id);
  await uploadGeminiAttachments(page, id, files, menu, {
    now: () => now,
    async sleep(ms) {
      now += ms;
      if (now - uploadTimes.at(-1) >= 400) spinner = null;
    },
  });
  assert.deepEqual(uploadTimes, [0, 400]);
  assert.equal(now, 800);
  assert.ok(readings.some(reading => reading.pending && reading.keys.length === 1));
  assert.ok(readings.some(reading => reading.pending && reading.keys.length === 2));
  const one = readings.find(reading => !reading.pending && reading.keys.length === 1);
  const two = readings.at(-1);
  assert.equal(two.pending, false);
  assert.equal(two.keys.length, 2);
  assert.equal(two.keys[0], one.keys[0]);
  assert.match(two.keys[0], /blob:fixture-photo-0/);
  assert.match(two.keys[1], /blob:fixture-photo-1/);
});

test('Gemini gives identical fallback thumbnails distinct keys within a batch wrapper', async t => {
  await runtime(t);
  const composer = attachmentComposer([previewImage('blob:fixture-same'), previewImage('blob:fixture-same')]);
  let result;
  const page = {
    url: () => priorUrl,
    async evaluate(fn, selectors) {
      assert.equal(fn, readGeminiDOM);
      result = readHistory([composer], selectors);
      return result;
    },
  };
  assert.equal(await geminiDraftPresent(page), true);
  assert.equal(result.attachmentKeys.length, 2);
  assert.equal(new Set(result.attachmentKeys).size, 2);
});

test('legacy doubled text is accepted only for a unique earlier anchor in the same conversation', () => {
  const old = userTurn(query(readerLabel('You said ' + priorText + '\n\n'), line(priorText)));
  const newer = userTurn(query(readerLabel('You said ' + prompt + '\n\n'), line(prompt)));
  const reply = assistantTurn('Answered this request');
  const attempt = {
    prompt, baselineCaptured: true, isNew: false, preUrl: priorUrl, prevLastUserText: `${priorText}\n\n${priorText}`,
  };
  const snapshot = readHistory([old, newer, reply], { legacyAnchor: true });
  assert.equal(anchorIndex(attempt, snapshot), 0);
  assert.equal(boundIndex(attempt, snapshot), 1);
  assert.equal(boundIndex(attempt, { ...snapshot, url: laterUrl }), -2);
  assert.equal(boundIndex({ ...attempt, prompt: `${prompt}\n\n${prompt}` }, snapshot), -2);
  const repeated = readHistory([old, userTurn(query(readerLabel('You said ' + priorText + '\n\n'), line(priorText))), newer, reply],
    { legacyAnchor: true });
  assert.equal(anchorIndex(attempt, repeated), -1);
});

test('real composer submission validates the attachment snapshot and clicks the existing send control once', () => {
  const composer = { contains: () => true };
  let clicks = 0;
  const element = {
    getClientRects: () => [{}], getAttribute: () => null, closest: selector => selector === 'composer' ? composer : null,
  };
  const editor = { ...element, innerText: prompt, textContent: prompt };
  const attachment = {
    ...element, tagName: 'UPLOADED-FILE', textContent: 'fixture-image.png',
    matches: selector => selector === 'attachment', contains: node => node === thumbnail, querySelectorAll: () => [],
  };
  const thumbnail = { ...attachment, tagName: 'IMG', contains: node => node === thumbnail };
  const button = { ...element, getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }), click: () => { clicks++; } };
  button.contains = e => e === button;
  let buttons = [button], topmost = button, progress = [];
  const selectors = {
    editor: 'editor', composer: 'composer', draftAttachment: 'attachment', attachmentItem: 'attachment',
    sendButton: 'send', uploadProgress: 'progress',
  };
  const observe = extra => vm.runInNewContext(`(${readGeminiDOM.toString()})(selectors)`, {
    selectors: { ...selectors, ...extra },
    document: {
      readyState: 'complete', body: { innerText: '' }, elementFromPoint: () => topmost,
      querySelectorAll: selector => ({ editor: [editor], attachment: [attachment, thumbnail], send: buttons, progress })[selector] || [],
    },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block' }),
    location: new URL(priorUrl),
  });
  const first = observe();
  assert.equal(first.hasDraftAttachment, true);
  assert.equal(first.attachmentKeys.length, 1);
  assert.equal(observe({ checkSend: true }).sendReady, true);
  buttons = [button, { ...button }];
  assert.equal(observe({ submitProof: first.draftProof }), false);
  buttons = [button];
  topmost = {};
  assert.equal(observe({ submitProof: first.draftProof }), false);
  topmost = button;
  progress = [element];
  assert.equal(observe({ submitProof: first.draftProof }), false);
  progress = [];
  attachment.textContent = 'another-fixture.png';
  assert.equal(observe({ submitProof: first.draftProof }), false);
  assert.equal(clicks, 0);
  attachment.textContent = 'fixture-image.png';
  assert.equal(observe({ submitProof: first.draftProof }), true);
  assert.equal(clicks, 1);
  assert.equal(editor.innerText, prompt);
  assert.equal(attachment.textContent, 'fixture-image.png');
});

test('a post-reload spinner outranks absence and never permanently confirms a send', async t => {
  const r = await runtime(t);
  const { id } = await r.init();
  let generating = true;
  const m = mockPage(priorUrl, () => ({ turns: [prior()], generating }));
  const result = await r.check(m, '--reload');
  assert.equal(result.state, 'STILL_GENERATING');
  assert.equal(result.reason, 'GENERATING_WITHOUT_PROMPT_MATCH');
  assert.equal(result.safeToResend, false);
  assert.equal(result.serverConfirmed, false);
  assert.equal((await r.stored(id)).serverConfirmed, false);
  assert.equal(m.reloaded, 1);
  generating = false;
  const cleared = await r.check(m);
  assert.equal(cleared.safeToResend, true);
});

test('a matched post-reload turn latches confirmation across later misses and blocks the wrapper before CDP', async t => {
  const r = await runtime(t);
  const { id, ask } = await r.init();
  const matched = mockPage(priorUrl, () => ({ turns: [prior(), turn(prompt, 'Verified answer', media(), 'new-turn')] }));
  assert.equal((await r.check(matched, '--reload')).serverConfirmed, true);
  const later = await r.check(mockPage(priorUrl, () => ({ turns: [prior()] })));
  assert.equal(later.reason, 'CONFIRMED_TURN_NOT_VISIBLE');
  assert.equal(later.safeToResend, false);
  assert.equal((await r.stored(id)).serverConfirmed, true);
  await assert.rejects(guardGeminiAsk(ask), refused('ALREADY_SERVER_CONFIRMED'));
});

test('concurrent guards allow exactly one verified resend, with the cap kept across processes', async t => {
  const r = await runtime(t);
  const { id, ask } = await r.init();
  const m = mockPage(priorUrl, () => ({ turns: [prior()] }));
  assert.equal((await r.check(m, '--reload')).safeToResend, true);

  const moduleUrl = new URL('../providers/gemini/gemini-media.mjs', import.meta.url).href;
  const script = `
    import { guardGeminiAsk } from ${JSON.stringify(moduleUrl)};
    const s = ${JSON.stringify({ url: priorUrl, gate: null, editorReady: true, generating: false, drafts: [], turns: [prior()], links: oldUrls })};
    const page = { url: () => s.url, isClosed: () => false, evaluate: async () => s };
    const connect = async () => ({ contexts: () => [{ pages: () => [page] }], close: async () => {} });
    try { console.log(await guardGeminiAsk(${JSON.stringify(ask)}, { connect, hold: async () => ({ active: 0 }) })); }
    catch (error) { console.error(error.message); process.exitCode = 4; }
  `;
  const invoke = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.once('error', reject);
    child.once('close', rc => resolve({ rc, stdout, stderr }));
  });
  const executions = await Promise.all([invoke(), invoke()]);
  assert.deepEqual(executions.map(x => x.rc).sort(), [0, 4]);
  assert.equal(executions.find(x => x.rc === 0).stdout.trim(), id);
  assert.match(executions.find(x => x.rc === 4).stderr, /RELAY_(?:MEDIA_BUSY|RESEND_LIMIT_REACHED)/);
  assert.equal((await r.stored(id)).resendCount, 1);
  await recordGeminiBaseline(m.page, id);
  await assert.rejects(guardGeminiAsk(ask, m.deps), refused('RESEND_LIMIT_REACHED'));
});

test('the guard gives a late-arriving new URL priority over an earlier verified drop', async t => {
  const r = await runtime(t);
  const { id, ask } = await r.init({ isNew: true });
  assert.equal((await r.check(mockPage(APP, () => ({})), '--reload')).safeToResend, true);
  await assert.rejects(guardGeminiAsk(ask, mockPage(laterUrl, () => ({})).deps), refused('OBSERVED_CONVERSATION_EXISTS'));
  const stored = await r.stored(id);
  assert.equal(stored.observedConversationId, 'fixture-later-chat');
  assert.equal(stored.resendCount, 0);
});

test('the guard rejects a prompt arriving during the final no-reload check', async t => {
  const r = await runtime(t);
  const { id, ask } = await r.init();
  assert.equal((await r.check(mockPage(priorUrl, () => ({ turns: [prior()] })), '--reload')).safeToResend, true);
  const m = mockPage(priorUrl, () => ({ turns: [prior(), turn(prompt, 'Just arrived')] }));
  await assert.rejects(guardGeminiAsk(ask, m.deps), refused('ALREADY_SERVER_CONFIRMED'));
  assert.equal(m.reloaded, 0);
  assert.equal((await r.stored(id)).resendCount, 0);
});

test('a previously visible same prompt, reply and image cannot leak into the matched follow-up', async t => {
  const r = await runtime(t);
  const oldPrompt = turn(prompt, 'Old matching text', media(true));
  await r.init({ baseline: mockPage(priorUrl, () => ({ turns: [oldPrompt, prior()] })) });
  const m = mockPage(priorUrl, () => ({ turns: [oldPrompt, prior(), turn(prompt), turn('Another question', 'Another answer', media(true))] }));
  const result = await r.check(m, '--reload');
  assert.equal(result.promptFound, true);
  assert.equal(result.state, 'STILL_GENERATING');
  assert.equal(result.lastReplyText, '');
  assert.deepEqual(result.hasMedia, media());
});

test('the matching draft skips a reload and the composer path spends the same one-send budget', async t => {
  const r = await runtime(t);
  const { ask, id } = await r.init();
  const m = mockPage(priorUrl, () => ({ turns: [prior()], drafts: [prompt] }));
  const result = await r.check(m, '--reload');
  assert.equal(result.state, 'PROMPT_MISSING');
  assert.equal(result.reason, 'UNSENT_DRAFT_IN_COMPOSER');
  assert.equal(result.hasDraftAttachment, false);
  assert.equal(result.recommendedAction, 'submit_existing_draft');
  assert.equal(result.safeToResend, false);
  await assert.rejects(guardGeminiAsk(ask, m.deps), refused('RESEND_NOT_VERIFIED'));
  const submitted = await execute(options(['submit-draft']), m.deps);
  assert.equal(submitted.code, 'DRAFT_SUBMITTED');
  assert.equal(submitted.resendCount, 1);
  assert.equal((await execute(options(['submit-draft']), m.deps)).code, 'RESEND_LIMIT_REACHED');
  assert.equal(m.submitted, 1);
  assert.equal(m.reloaded, 0);
  assert.equal((await r.stored(id)).resendCount, 1);
});

test('checking a hidden draft leaves its tab alone and explicit submission activates it once', async t => {
  const r = await runtime(t);
  await r.init();
  const m = mockPage(priorUrl, () => ({ turns: [prior()], drafts: [prompt] }), { visibility: 'hidden' });
  assert.equal((await r.check(m)).recommendedAction, 'submit_existing_draft');
  assert.equal(m.activations, 0);
  assert.equal((await execute(options(['submit-draft']), m.deps)).code, 'DRAFT_SUBMITTED');
  assert.equal(m.activations, 1);
  assert.equal(m.submitted, 1);
});

test('an attachment-only or still-uploading draft is protected without fabricating a matching prompt', async t => {
  const r = await runtime(t);
  await r.init();
  for (const draft of [{ drafts: [] }, { drafts: [prompt], pendingUpload: true }]) {
    const m = mockPage(priorUrl, () => ({ turns: [prior()], ...draft, hasDraftAttachment: true }));
    const result = await r.check(m, '--reload');
    assert.equal(result.reason, 'UNVERIFIED_DRAFT_IN_COMPOSER');
    assert.equal(result.hasDraftAttachment, true);
    assert.equal(result.recommendedAction, null);
    assert.equal(m.reloaded, 0);
  }
});

test('progress keeps checks read-only, stagnation permits lossless refresh, and the cap is enforced', async t => {
  const r = await runtime(t);
  await r.init();
  let reply = 'A';
  const m = mockPage(priorUrl, () => ({ generating: true, turns: [prior(), turn(prompt, reply)] }));
  const first = await r.check(m, '--reload');
  assert.equal(first.shouldReloadNext, false);
  assert.equal(first.serverConfirmed, true);
  reply = 'AB';
  const moving = await r.check(m);
  assert.equal(moving.progressChanged, true);
  assert.equal(moving.shouldReloadNext, false);
  assert.equal((await r.check(m, '--reload')).skippedReloadReason, 'progressing');
  for (let i = 1; i < MAX_RELOADS; i++) {
    await r.check(m);
    const still = await r.check(m);
    assert.equal(still.progressChanged, false);
    assert.equal(still.shouldReloadNext, true);
    assert.equal((await r.check(m, '--reload')).reloadCount, i + 1);
  }
  await r.check(m);
  assert.equal((await r.check(m)).shouldReloadNext, false);
  assert.equal((await r.check(m, '--reload')).skippedReloadReason, 'reload_limit');
  assert.equal(m.reloaded, MAX_RELOADS);
});

test('URL and DOM gates stop immediately with zero reloads or retries', async t => {
  const r = await runtime(t);
  await r.init();
  const cases = [['https://www.google.com/sorry/index', 'SORRY_GATE'], ['https://accounts.google.com/', 'LOGIN_REQUIRED'], [priorUrl, 'CAPTCHA_GATE']];
  for (const [url, gate] of cases) {
    const m = mockPage(url, () => ({ gate }));
    const result = await r.check(m, '--reload');
    assert.equal(result.ok, false);
    assert.equal(result.state, 'GATE');
    assert.equal(result.reason, gate);
    assert.equal(result.safeToResend, false);
    assert.equal(m.reloaded, 0);
    assert.equal(m.reads, url === priorUrl ? 1 : 0);
  }
});

test('explicit refresh respects a media fetch lock and a busy hold', async t => {
  const r = await runtime(t);
  await r.init();
  const m = mockPage(priorUrl, () => ({ generating: true, turns: [prior()] }));
  const busy = await execute(options(['check', '--reload']), { ...m.deps, hold: async () => ({ active: 1 }) });
  assert.equal(busy.code, 'HOLD_BUSY');
  assert.equal(busy.skippedReloadReason, 'hold_busy');
  const fetchLock = path.join(r.home, 'state', 'media-fetch.lock');
  await fs.writeFile(fetchLock, JSON.stringify({ pid: process.pid, id: '00000000-0000-0000-0000-000000000001', cdp: endpoint }));
  const locked = await r.check(m, '--reload');
  assert.equal(locked.code, 'MEDIA_BUSY');
  assert.equal(locked.skippedReloadReason, 'hold_busy');
  assert.equal(m.reloaded, 0);
  assert.equal(m.reads, 0);
});

test('baseline read failure stops before composer work and never authorizes a blind resend', async t => {
  const r = await runtime(t);
  const ask = r.request();
  const id = await guardGeminiAsk(ask);
  await assert.rejects(recordGeminiBaseline({ url: () => priorUrl, evaluate: async fn => {
    if (fn.name === 'readTabVisibility') return 'visible';
    throw new Error('Mock CDP interruption');
  } }, id), refused('PRE_SEND_UNVERIFIED'));
  const one = await r.stored(id);
  assert.equal(one.baselineCaptured, false);
  assert.equal((await fs.stat(r.stateFile)).mode & 0o777, 0o600);
  await assert.rejects(guardGeminiAsk(ask), refused('RESEND_NOT_VERIFIED'));
  const follow = await r.check(mockPage(priorUrl, () => ({ turns: [prior()] })), '--reload');
  assert.equal(follow.reason, 'MISSING_BASELINE');
  assert.equal(follow.safeToResend, false);
});

test('distinct parallel requests preserve their snapshots and a typed prefix selects the right attempt', async t => {
  const r = await runtime(t);
  const different = 'A distinct follow-up question for another operator';
  const [one, two] = await Promise.all([guardGeminiAsk(r.request()), guardGeminiAsk(r.request(false, different))]);
  const p = mockPage(priorUrl, () => ({ turns: [prior()] })).page;
  await recordGeminiBaseline(p, two);
  await recordGeminiBaseline(p, one);
  assert.equal((await r.state()).attempts.length, 2);
  assert.equal((await r.state()).active[endpoint], one);
  const result = await r.check(mockPage(priorUrl, () => ({ turns: [prior(), turn(prompt, 'Correct reply')] })), '--reload', '--expected-prompt', 'Explain how a careful');
  assert.equal(result.attemptId, one);
  assert.equal(result.lastReplyText, 'Correct reply');
  assert.equal((await r.stored(two)).baselineCaptured, true);
});

test('the wrapper condition is wired only for asks and the guard rejects changed resend intent', async t => {
  const r = await runtime(t);
  const wrapper = await fs.readFile(fileURLToPath(new URL('../bin/web-ai-relay', import.meta.url)), 'utf8');
  assert.match(wrapper, /if \[ "\$cmd" = ask \]; then\s+export WEB_AI_RELAY_GUARD=1/);
  const { ask } = await r.init({ isNew: true });
  const m = mockPage(APP, () => ({}));
  assert.equal((await r.check(m, '--reload')).safeToResend, true);
  await assert.rejects(guardGeminiAsk({ ...ask, limits: { ...ask.limits, startNew: false } }, m.deps), refused('RESEND_CONTEXT_MISMATCH'));
  await assert.rejects(guardGeminiAsk({ ...ask, prompt: prompt.replace('a careful', 'a  careful') }, m.deps), refused('RESEND_PROMPT_MISMATCH'));
});
