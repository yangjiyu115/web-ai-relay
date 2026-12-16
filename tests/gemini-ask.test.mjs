import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as relay from '../providers/gemini/gemini-media.mjs';
import { APP } from '../providers/gemini/gemini-recovery.mjs';

const endpoint = 'http://127.0.0.1:19468';
const url = `${APP}/fixture-attachment-chat`;
const prompt = 'Explain the two fixture pictures';
const refused = code => err => JSON.parse(err.message).code === `RELAY_${code}`;

async function scenario(t, { onFile, openMenu = false, fileCount = 2 } = {}) {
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
  const paths = Array.from({ length: fileCount }, (_, index) => path.join(home, `fixture-${index + 1}.jpg`));
  await Promise.all(paths.map(file => fs.writeFile(file, 'fixture only')));
  let now = 0;
  const state = {
    url, menu: openMenu, slot: openMenu, pendingUpload: false, keys: [], drafts: [], gate: null, generating: false,
    turns: [{ key: 'fixture-original-turn', texts: ['An earlier fixture question'] }], actions: [],
  };
  const request = { prompt, limits: { cdpUrl: endpoint, startNew: false }, target: { tools: { filePaths: paths } } };
  const id = await relay.guardGeminiAsk(request);
  const page = {
    url: () => state.url,
    isClosed: () => false,
    count: async () => Number(state.slot),
    async setInputFiles(selector, [file], timeout) {
      assert.equal(selector, 'input[type="file"]');
      assert.ok(timeout > 0 && timeout <= 15000);
      if (!state.slot) return false;
      const index = paths.indexOf(file);
      assert.ok(index >= 0);
      state.actions.push(`upload-${index + 1}`);
      if (onFile) onFile(state, index);
      else state.keys.push(`preview-${index + 1}`);
      return true;
    },
    async evaluate(fn, arg) {
      assert.equal(fn.name, 'readGeminiDOM');
      const historyKey = JSON.stringify([state.url, state.turns.map(turn => [turn.key, turn.texts])]);
      const draftProof = JSON.stringify([historyKey, state.drafts, state.keys, state.pendingUpload]);
      if (arg.submitProof !== undefined) {
        if (arg.submitProof !== draftProof) return false;
        state.actions.push('click');
        return true;
      }
      return {
        url: state.url, gate: state.gate, editorReady: true, generating: state.generating, drafts: [...state.drafts],
        pendingUpload: state.pendingUpload, hasDraftAttachment: state.keys.length > 0, attachmentKeys: [...state.keys],
        turns: [...state.turns], links: [], draftProof, historyKey, modelTurns: 1,
      };
    },
  };
  const menu = {
    selector: 'input[type="file"]',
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
  const prepare = () => relay.recordGeminiBaseline(page, id);
  const upload = (files = paths) => relay.uploadGeminiAttachments(page, id, files, menu, deps);
  const media = subcommand => relay.execute(relay.options([subcommand]), deps);
  return { state, page, paths, id, deps, prepare, upload, media, now: () => now };
}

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
  assert.equal((await f.media('submit-draft')).code, 'DRAFT_SUBMITTED');
  assert.equal(f.state.actions.filter(action => action === 'click').length, 1);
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
  assert.equal(f.now(), 15000);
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
