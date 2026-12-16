import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as relay from '../providers/gemini/gemini-media.mjs';
import { APP } from '../providers/gemini/gemini-recovery.mjs';
import { applyPatches } from '../scripts/apply-patches.mjs';
import { stageUpstream } from './upstream-fixture.mjs';

const endpoint = 'http://127.0.0.1:19468';
const url = `${APP}/fixture-attachment-chat`;
const prompt = 'Explain the two fixture pictures';
const attachmentTimeoutMs = 30000;
const refused = code => err => JSON.parse(err.message).code === `RELAY_${code}`;
const fileInput = 'input[type="file"]';
const mediaInput = `${fileInput}[accept*="image/"]`;
const directDocumentInput = `uploader > ${fileInput}:not([accept*="image/"])`;
const menuDocumentInput = `images-files-uploader ${fileInput}`;
const threeInputSlots = {
  [fileInput]: ['menu-document', 'media', 'document'],
  [`uploader > ${mediaInput}`]: ['media'],
  [mediaInput]: ['media'],
  [directDocumentInput]: ['document'],
  [menuDocumentInput]: ['menu-document'],
};

async function scenario(t, { onFile, openMenu = false, fileCount = 2, extensions, slots, startNew = false } = {}) {
  const home = await fs.mkdtemp(path.join(tmpdir(), 'relay-ask-test-'));
  const saved = { home: process.env.WEB_AI_RELAY_HOME, port: process.env.WEB_AI_RELAY_PORT };
  process.env.WEB_AI_RELAY_HOME = home;
  process.env.WEB_AI_RELAY_PORT = '19468';
  t.after(async () => {
    if (saved.home === undefined) delete process.env.WEB_AI_RELAY_HOME;
    else process.env.WEB_AI_RELAY_HOME = saved.home;
    if (saved.port === undefined) delete process.env.WEB_AI_RELAY_PORT;
    else process.env.WEB_AI_RELAY_PORT = saved.port;
    await fs.rm(home, { recursive: true, force: true });
  });
  const fileTypes = extensions || Array(fileCount).fill('jpg');
  const paths = fileTypes.map((ext, index) => path.join(home, `fixture-${index + 1}.${ext}`));
  await Promise.all(paths.map(file => fs.writeFile(file, 'fixture only')));
  let now = 0;
  const state = {
    url: startNew ? APP : url,
    menu: openMenu, slot: openMenu, pendingUpload: false, keys: [], drafts: [], gate: null, generating: false,
    turns: startNew ? [] : [{ key: 'fixture-original-turn', texts: ['An earlier fixture question'] }], actions: [],
    sendReady: true, fileWrites: [], visibility: 'visible', activations: 0, canActivate: true, visibilityReadsAfterActivation: 0,
  };
  const request = {
    prompt, limits: { cdpUrl: endpoint, startNew },
    target: { tools: { filePaths: paths, search: false, image: false, research: false } },
  };
  const id = await relay.guardGeminiAsk(request);
  const matchingSlots = selector => slots ? slots[selector] || [] :
    state.slot && selector === fileInput ? ['legacy'] : [];
  const page = {
    url: () => state.url,
    isClosed: () => false,
    page: {
      async bringToFront() {
        state.activations++;
        state.visibilityReadsAfterActivation = 0;
      },
    },
    async reload() {},
    count: async selector => matchingSlots(selector).length,
    async fill(selectors, text) {
      assert.ok(selectors.length);
      state.actions.push('fill');
      state.drafts = [text];
      return true;
    },
    async pressEnter() { state.actions.push('enter'); },
    async setInputFiles(selector, [file], timeout) {
      assert.ok(timeout > 0 && timeout <= attachmentTimeoutMs);
      const matches = matchingSlots(selector);
      if (matches.length !== 1) return false;
      const index = paths.indexOf(file);
      assert.ok(index >= 0);
      state.fileWrites.push([path.extname(file), matches[0]]);
      state.actions.push(`upload-${index + 1}`);
      if (onFile) onFile(state, index);
      else state.keys.push(`preview-${index + 1}`);
      return true;
    },
    async evaluate(fn, arg) {
      if (fn.name === 'readTabVisibility') {
        if (state.visibility === 'hidden' && state.activations && state.canActivate && ++state.visibilityReadsAfterActivation === 2) {
          state.visibility = 'visible';
        }
        return state.visibility;
      }
      if (Array.isArray(arg)) return { text: 'Auto', aria: '' };
      if (fn.name === 'isGeminiToolsOpen') return state.menu;
      if (fn.name === 'clickGeminiTools') return menu.toggle();
      if (typeof arg === 'string') return state.drafts.length ? 'ready' : 'waiting';
      assert.equal(fn.name, 'readGeminiDOM');
      if (arg.submitProof !== undefined) state.beforeClick?.();
      const historyKey = JSON.stringify([state.url, state.turns.map(turn => [turn.key, turn.texts])]);
      const draftProof = JSON.stringify([historyKey, state.drafts, state.keys, state.pendingUpload]);
      if (arg.submitProof !== undefined) {
        if (arg.submitProof !== draftProof || !state.sendReady || state.gate || state.pendingUpload) return false;
        state.actions.push('click');
        state.afterClick?.();
        return true;
      }
      return {
        url: state.url, gate: state.gate, editorReady: state.visibility === 'visible', generating: state.generating, drafts: [...state.drafts],
        pendingUpload: state.pendingUpload, hasDraftAttachment: state.keys.length > 0, attachmentKeys: [...state.keys],
        turns: [...state.turns], links: [], draftProof, historyKey, modelTurns: 1, sendReady: state.sendReady,
      };
    },
  };
  const menu = {
    selector: fileInput,
    isOpen: async () => state.menu,
    async toggle() {
      state.actions.push(state.menu ? 'close-menu' : 'open-menu');
      state.menu = !state.menu;
      state.slot = state.menu;
      return true;
    },
  };
  const deps = {
    now: () => now,
    async sleep(ms) {
      now += ms;
      if (state.onTick) state.onTick();
    },
    connect: async received => {
      assert.equal(received, endpoint);
      return { contexts: () => [{ pages: () => [page] }], close: async () => {} };
    },
    hold: async () => ({ active: 0 }),
  };
  const prepare = (attemptId = id) => relay.recordGeminiBaseline(page, attemptId);
  const upload = (attemptId = id) => relay.uploadGeminiAttachments(page, attemptId, paths, menu, deps);
  const send = (attemptId = id) => relay.sendGeminiAttachmentPrompt(page, attemptId, prompt, deps);
  const media = (...args) => relay.execute(relay.options(args), deps);
  return { state, page, id, deps, home, request, prepare, upload, send, media, now: () => now };
}

for (const [extensions, expected] of [
  [['jpg'], [['.jpg', 'media']]],
  [['pdf', 'docx'], [['.pdf', 'document'], ['.docx', 'document']]],
  [['jpg', 'JPG'], [['.jpg', 'media'], ['.JPG', 'media']]],
]) {
  test(`three-input uploader routes ${extensions.join('+')} to the direct slot without opening the menu`, async t => {
    const f = await scenario(t, { extensions, slots: threeInputSlots });
    await f.prepare();
    await f.upload();
    assert.deepEqual(f.state.fileWrites, expected);
    assert.equal(f.state.actions.length, extensions.length);
    await relay.verifyGeminiPreSend(f.page, f.id);
  });
}

test('three-input uploader uses a unique secondary slot when the direct match is missing or ambiguous', async t => {
  const f = await scenario(t, { extensions: ['mov', 'pdf'], slots: {
    ...threeInputSlots,
    [`uploader > ${mediaInput}`]: [],
    [directDocumentInput]: ['document', 'second-document'],
  } });
  await f.prepare();
  await f.upload();
  assert.deepEqual(f.state.fileWrites, [['.mov', 'media'], ['.pdf', 'menu-document']]);
  assert.deepEqual(f.state.actions, ['upload-1', 'upload-2']);
});

test('three-input uploader stops when neither media selector identifies a unique slot', async t => {
  const f = await scenario(t, { extensions: ['jpg'], slots: {
    ...threeInputSlots,
    [fileInput]: ['media', 'other-media', 'document'],
    [`uploader > ${mediaInput}`]: ['media', 'other-media'],
    [mediaInput]: ['media', 'other-media'],
  } });
  await f.prepare();
  await assert.rejects(f.upload(), refused('UPLOAD_INCOMPLETE'));
  assert.deepEqual(f.state.fileWrites, []);
  assert.deepEqual(f.state.actions, []);
});

test('upload verifies two previews through delay, pending upload and a replaced second input', async t => {
  const f = await scenario(t, { onFile(state, index) {
    const start = f.now();
    state.pendingUpload = true;
    state.onTick = () => {
      if (f.now() - start < 3200) return;
      state.keys.push(`generic-preview-${index + 1}`);
      state.pendingUpload = false;
      state.onTick = null;
    };
    if (index === 0) {
      state.menu = false;
      state.slot = false;
    }
  } });
  await f.prepare();
  await f.upload();
  assert.deepEqual(f.state.actions, ['open-menu', 'upload-1', 'open-menu', 'upload-2', 'close-menu']);
  assert.ok(f.now() >= 6400);
  await relay.verifyGeminiPreSend(f.page, f.id);
  f.state.drafts = [prompt];
  assert.equal((await f.media('check')).recommendedAction, 'submit_existing_draft');
  f.state.afterClick = () => { f.state.generating = true; };
  assert.equal((await f.media('submit-draft')).code, 'DRAFT_SUBMITTED');
  assert.equal(f.state.actions.filter(action => action === 'click').length, 1);
});

test('each attachment can take 27 seconds before its preview is ready', async t => {
  const f = await scenario(t, { onFile(state, index) {
    const readyAt = f.now() + 27000;
    state.pendingUpload = true;
    state.onTick = () => {
      if (f.now() < readyAt) return;
      state.keys.push(`slow-preview-${index + 1}`);
      state.pendingUpload = false;
      state.onTick = null;
    };
  } });
  await f.prepare();
  await f.upload();
  assert.equal(f.now(), 54000);
  await relay.verifyGeminiPreSend(f.page, f.id);
});

test('upload preserves a pre-existing tools menu and rejects a second preview that replaces the first', async t => {
  const f = await scenario(t, { openMenu: true, onFile(state, index) {
    state.keys = [`preview-${index + 1}`];
  } });
  await f.prepare();
  await assert.rejects(f.upload(), refused('UPLOAD_INCOMPLETE'));
  assert.deepEqual(f.state.actions, ['upload-1', 'upload-2']);
  assert.deepEqual(f.state.keys, ['preview-2']);
  f.state.drafts = [prompt];
  assert.equal((await f.media('check')).recommendedAction, null);
  assert.equal((await f.media('submit-draft')).code, 'DRAFT_NOT_VERIFIED');
});

test('a filename from history cannot replace a composer preview and expiry leaves a known no-gesture attempt', async t => {
  const f = await scenario(t, { onFile() {} });
  f.state.turns[0].texts = ['Earlier response mentions fixture-1.jpg'];
  await f.prepare();
  await assert.rejects(f.upload(), refused('UPLOAD_INCOMPLETE'));
  assert.deepEqual(f.state.actions, ['open-menu', 'upload-1', 'close-menu']);
  assert.equal(f.now(), attachmentTimeoutMs);
});

test('two empty upload failures release the unused resend for an explicit retry', async t => {
  let writes = 0;
  const f = await scenario(t, { fileCount: 1, onFile(state) {
    if (++writes === 3) state.keys.push('fixture-ready-preview');
  } });
  await f.prepare();
  await assert.rejects(f.upload(), refused('UPLOAD_INCOMPLETE'));
  assert.equal((await f.media('check', '--reload')).safeToResend, true);

  const reserved = await relay.guardGeminiAsk(f.request, f.deps);
  await f.prepare(reserved);
  await assert.rejects(f.upload(reserved), refused('UPLOAD_INCOMPLETE'));
  assert.deepEqual(f.state.keys, []);
  assert.deepEqual(f.state.drafts, []);
  assert.ok(!f.state.actions.includes('click'));

  const retry = await relay.guardGeminiAsk(f.request, f.deps);
  await assert.rejects(relay.claimGeminiSubmission(f.page, reserved), refused('ATTEMPT_CHANGED'));
  await f.prepare(retry);
  await f.upload(retry);
  f.state.afterClick = () => { f.state.generating = true; };
  await f.send(retry);
  assert.equal(f.state.actions.filter(action => action === 'click').length, 1);
  await assert.rejects(relay.guardGeminiAsk(f.request, f.deps), refused('RESEND_LIMIT_REACHED'));
});

test('an upload failure with a partial composer batch retains the resend reservation', async t => {
  let writes = 0;
  const f = await scenario(t, { onFile(state) {
    if (++writes === 2) state.keys.push('fixture-partial-preview');
  } });
  await f.prepare();
  await assert.rejects(f.upload(), refused('UPLOAD_INCOMPLETE'));
  assert.equal((await f.media('check', '--reload')).safeToResend, true);
  const reserved = await relay.guardGeminiAsk(f.request, f.deps);
  await f.prepare(reserved);
  await assert.rejects(f.upload(reserved), refused('UPLOAD_INCOMPLETE'));
  assert.deepEqual(f.state.keys, ['fixture-partial-preview']);
  assert.equal((await f.media('check')).hasDraftAttachment, true);
  await assert.rejects(relay.guardGeminiAsk(f.request, f.deps), refused('RESEND_LIMIT_REACHED'));
});

test('a gesture claimed during the empty composer recheck keeps the reservation locked', async t => {
  const f = await scenario(t, { fileCount: 1, openMenu: true, onFile() {} });
  await f.prepare();
  await assert.rejects(f.upload(), refused('UPLOAD_INCOMPLETE'));
  assert.equal((await f.media('check', '--reload')).safeToResend, true);
  const reserved = await relay.guardGeminiAsk(f.request, f.deps);
  await f.prepare(reserved);

  const deadline = f.now() + attachmentTimeoutMs;
  const evaluate = f.page.evaluate;
  let claimed = false;
  f.page.evaluate = async (fn, arg) => {
    const result = await evaluate(fn, arg);
    if (!claimed && fn.name === 'readGeminiDOM' && f.now() >= deadline) {
      await relay.claimGeminiSubmission(f.page, reserved);
      claimed = true;
    }
    return result;
  };
  await assert.rejects(f.upload(reserved), refused('UPLOAD_INCOMPLETE'));
  assert.equal(claimed, true);
  const stored = JSON.parse(await fs.readFile(path.join(f.home, 'state', 'gemini-attempts.json'), 'utf8'));
  assert.equal(stored.attempts[0].attemptId, reserved);
  assert.equal(stored.attempts[0].submissionMayHaveOccurred, true);
  assert.equal(stored.attempts[0].resendCount, 1);
});

test('preflight rejects an older attachment-only draft before changing the composer', async t => {
  const f = await scenario(t);
  f.state.keys = ['unowned-preview'];
  await assert.rejects(f.prepare(), refused('DRAFT_PRESENT'));
  assert.deepEqual(f.state.actions, []);
  assert.deepEqual(f.state.keys, ['unowned-preview']);
});

test('the final pre-send check rejects a user turn that arrives during upload', async t => {
  const f = await scenario(t);
  await f.prepare();
  await f.upload();
  await relay.verifyGeminiPreSend(f.page, f.id);
  f.state.turns.push({ key: 'fixture-late-turn', texts: [prompt] });
  await assert.rejects(relay.verifyGeminiPreSend(f.page, f.id), refused('PRE_SEND_UNVERIFIED'));
  assert.equal(f.state.actions.filter(action => action === 'click').length, 0);
});

test('a slow attachment receipt times out as unverified and cannot spend another gesture', async t => {
  const f = await scenario(t);
  await f.prepare();
  await f.upload();
  const started = f.now();
  await assert.rejects(f.send(), refused('SUBMISSION_UNVERIFIED'));
  assert.ok(f.now() - started >= 1000 && f.now() - started <= 2000);
  assert.equal(f.state.actions.filter(action => action === 'click').length, 1);
  assert.deepEqual(f.state.drafts, [prompt]);
  assert.equal((await f.media('check')).recommendedAction, null);
  assert.equal((await f.media('submit-draft')).code, 'SUBMISSION_UNVERIFIED');
  await assert.rejects(relay.guardGeminiAsk(f.request, f.deps), refused('SUBMISSION_UNVERIFIED'));
});

test('a new-chat route can acknowledge the corresponding turn after a single click', async t => {
  const f = await scenario(t, { startNew: true });
  await f.prepare();
  await f.upload();
  f.state.afterClick = () => {
    f.state.url = `${APP}/fixture-new-chat`;
    f.state.turns.push({ key: 'fixture-new-turn', texts: [prompt] });
  };
  await f.send();
  assert.deepEqual(f.state.actions.slice(-2), ['fill', 'click']);
});

test('a blocked control fails before claiming and changed attachment proof skips the click', async t => {
  const f = await scenario(t);
  await f.prepare();
  await f.upload();
  f.state.sendReady = false;
  await assert.rejects(f.send(), refused('PRE_SEND_UNVERIFIED'));
  const status = JSON.parse(await fs.readFile(path.join(f.home, 'state', 'gemini-attempts.json'), 'utf8'));
  assert.equal(status.attempts[0].submissionMayHaveOccurred, false);
  f.state.drafts = [];
  f.state.sendReady = true;
  f.state.beforeClick = () => { f.state.keys[1] = 'other-preview'; };
  await assert.rejects(f.send(), refused('PRE_SEND_UNVERIFIED'));
  assert.ok(!f.state.actions.includes('click'));
  assert.equal((await f.media('check')).safeToResend, false);
});

for (const hiddenBefore of ['baseline', 'upload', 'send', null]) {
  const behavior = hiddenBefore ? `activates Gemini when hidden before ${hiddenBefore}` : 'leaves the visible Gemini tab alone';
  test(`attachment ask ${behavior}`, async t => {
    const f = await scenario(t, { fileCount: 1 });
    if (hiddenBefore === 'baseline') f.state.visibility = 'hidden';
    await f.prepare();
    assert.equal(f.state.visibility, 'visible');
    if (hiddenBefore === 'upload') f.state.visibility = 'hidden';
    await f.upload();
    assert.equal(f.state.visibility, 'visible');
    if (hiddenBefore === 'send') f.state.visibility = 'hidden';
    f.state.afterClick = () => {
      assert.equal(f.state.visibility, 'visible');
      f.state.generating = true;
    };
    await f.send();
    assert.equal(f.state.activations, hiddenBefore ? 1 : 0);
    assert.equal(f.state.actions.filter(action => action === 'click').length, 1);
  });
}

test('an unresponsive hidden tab times out before writing an attachment', { timeout: 5000 }, async t => {
  const f = await scenario(t, { fileCount: 1 });
  await f.prepare();
  f.state.visibility = 'hidden';
  f.state.canActivate = false;
  await assert.rejects(f.upload(), refused('TAB_NOT_VISIBLE'));
  assert.equal(f.state.activations, 1);
  assert.deepEqual(f.state.actions, []);
});

test('losing the click response leaves the attempt locked and a later reply remains recoverable', async t => {
  const f = await scenario(t);
  await f.prepare();
  await f.upload();
  f.state.afterClick = () => { throw new Error('Fixture CDP reply lost'); };
  await assert.rejects(f.send(), refused('SUBMISSION_UNVERIFIED'));
  f.state.drafts = [];
  f.state.keys = [];
  f.state.turns.push({
    key: 'fixture-arrived-turn', texts: [prompt],
    reply: { replyText: 'Late fixture answer', hasMedia: { image: false, file: false, video: false } },
  });
  assert.equal((await f.media('check')).lastReplyText, 'Late fixture answer');
  assert.equal(f.state.actions.filter(action => action === 'click').length, 1);
});

test('patched ask uses the attachment click path and text still takes the editor Enter path', async t => {
  const f = await scenario(t, { openMenu: true });
  const { target, listener } = await stageUpstream(f.home);
  await applyPatches({ targetDir: target });
  await fs.appendFile(listener, '\nexport { askSite, gemini };\n');
  const { askSite, gemini } = await import(pathToFileURL(listener).href);
  const provider = Object.assign(Object.create(gemini), {
    openConversation: async () => {},
    isSignedIn: async () => true,
    getThread: async () => [],
    getReplies: async () => [],
    waitForReply: async () => 'Fixture reply',
  });
  const services = { provider, browser: { findOrOpenGeminiPage: async () => f.page } };
  f.state.afterClick = () => { f.state.keys = []; f.state.drafts = []; };
  const answer = await askSite(services, { prompt, timeoutMs: 60000 }, f.request.target, f.id);
  assert.equal(answer.reply, 'Fixture reply');
  assert.deepEqual(f.state.actions, ['upload-1', 'upload-2', 'fill', 'click']);

  const text = 'A distinct text-only fixture request';
  const id = await relay.guardGeminiAsk({ ...f.request, prompt: text, target: undefined });
  const textAnswer = await askSite(services, { prompt: text, timeoutMs: 45000 }, undefined, id);
  assert.equal(textAnswer.reply, 'Fixture reply');
  assert.deepEqual(f.state.actions.slice(-2), ['fill', 'enter']);
});
