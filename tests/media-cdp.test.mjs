#!/usr/bin/env node
// Offline mock-CDP tests for providers/gemini/gemini-media.mjs:
// frame lineage, OOPIF parentFrameId, transient download popup, stall/cancel,
// dirty-state refusal & reset, foreign download quarantine, and options gates.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { options, execute } from '../providers/gemini/gemini-media.mjs';

const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'web-ai-relay-media-cdp-'));

class MockBrowserSession extends EventEmitter {
  constructor(mode) {
    super();
    this.mode = mode;
    this.calls = [];
    this.guid = randomUUID();
    this.timers = [];
  }
  async send(method, params = {}) {
    this.calls.push([method, params]);
    if (method === 'Browser.setDownloadBehavior') {
      if (params.behavior === 'allowAndName') {
        this.dir = params.downloadPath;
        this.started = true;
      }
      if (params.behavior === 'default' && params.eventsEnabled === false && this.mode === 'restorefail') {
        throw new Error('injected restore rejection');
      }
    } else if (method === 'Browser.cancelDownload') {
      assert.equal(params.guid, this.guid);
      this.emit('Browser.downloadProgress', { guid: this.guid, state: 'canceled', totalBytes: 9, receivedBytes: 1 });
      for (const t of this.timers) clearTimeout(t);
    }
    return {};
  }
  async click() {
    let frameId = 'fixture-frame';
    if (this.mode === 'child' || this.mode === 'foreign-child') {
      this.pageSession.emit('Page.frameAttached', { frameId: 'own-child', parentFrameId: 'fixture-nested' });
      this.pageSession.emit('Page.frameNavigated', { frame: { id: 'own-child', parentId: 'fixture-nested' } });
      this.pageSession.emit('Page.frameDetached', { frameId: 'own-child' });
      frameId = 'own-child';
      if (this.mode === 'foreign-child') {
        const fg = randomUUID();
        this.foreignGuid = fg;
        this.pageSession.emit('Page.frameAttached', { frameId: 'other-child', parentFrameId: 'other-root' });
        this.pageSession.emit('Page.frameNavigated', { frame: { id: 'other-child', parentId: 'other-root' } });
        this.emit('Target.targetCreated', { targetInfo: { type: 'iframe', targetId: 'other-child', openerFrameId: 'other-root' } });
        this.emit('Browser.downloadWillBegin', { guid: fg, frameId: 'other-child', suggestedFilename: 'other.txt' });
        await fs.writeFile(path.join(this.dir, fg), 'foreign-data');
        this.emit('Browser.downloadProgress', { guid: fg, state: 'completed', totalBytes: 12, receivedBytes: 12 });
      }
    }
    if (this.mode === 'oopif-parent') {
      this.emit('Target.targetCreated', { targetInfo: { type: 'iframe', targetId: 'own-oopif', parentFrameId: 'fixture-frame', url: 'about:srcdoc' } });
      frameId = 'own-oopif';
    }
    if (this.mode === 'transient-page') {
      this.emit('Target.targetCreated', {
        targetInfo: { type: 'page', targetId: 'transient-dl', openerId: 'fixture-target', openerFrameId: 'fixture-frame', url: '' },
      });
      frameId = 'transient-dl';
    }
    this.emit('Browser.downloadWillBegin', { guid: this.guid, frameId, suggestedFilename: 'unit.txt', url: 'blob:fixture' });
    if (this.mode === 'transient-page') {
      this.emit('Target.targetDestroyed', { targetId: 'transient-dl' });
    }
    await fs.writeFile(path.join(this.dir, this.guid + '.crdownload'), 'x');
    this.emit('Browser.downloadProgress', { guid: this.guid, state: 'inProgress', totalBytes: 9, receivedBytes: 1 });
    if (this.mode === 'cancel') {
      this.timers.push(setTimeout(() => this.emit('Browser.downloadProgress', { guid: this.guid, state: 'canceled', totalBytes: 9, receivedBytes: 1 }), 25));
      return;
    }
    if (this.mode === 'stall') return;
    if (this.mode === 'slow') {
      for (let i = 2; i <= 8; i++) {
        this.timers.push(setTimeout(() => this.emit('Browser.downloadProgress', { guid: this.guid, state: 'inProgress', totalBytes: 9, receivedBytes: i }), i * 45));
      }
      this.timers.push(setTimeout(async () => {
        await fs.writeFile(path.join(this.dir, this.guid), 'gold-data');
        await fs.unlink(path.join(this.dir, this.guid + '.crdownload'));
        this.emit('Browser.downloadProgress', { guid: this.guid, state: 'completed', totalBytes: 9, receivedBytes: 9 });
      }, 420));
      return;
    }
    await fs.writeFile(path.join(this.dir, this.guid), 'gold-data');
    await fs.unlink(path.join(this.dir, this.guid + '.crdownload'));
    this.emit('Browser.downloadProgress', { guid: this.guid, state: 'completed', totalBytes: 9, receivedBytes: 9 });
  }
  async detach() {
    for (const t of this.timers) clearTimeout(t);
  }
}

function makeFixture(mode, visibility = 'visible') {
  const session = new MockBrowserSession(mode);
  let activations = 0;
  const rootHandle = {
    asElement() { return this; },
    dispose: async () => {},
    evaluate: async (_fn, arg) => arg.label instanceof RegExp
      ? undefined
      : { controls: [{ index: 0, label: 'Download file', visible: true, kind: 'file', action: 'click', natural: null }], images: [] },
    $$: async () => [{ evaluate: async () => {
      assert.equal(visibility, 'visible');
      return session.click();
    } }],
  };
  const page = {
    url: () => 'file:///fixture.html',
    isClosed: () => false,
    async bringToFront() {
      activations++;
      visibility = 'visible';
    },
    async evaluate(fn) {
      assert.equal(fn.name, 'readTabVisibility');
      return visibility;
    },
    evaluateHandle: async () => rootHandle,
  };
  const pageSession = new EventEmitter();
  pageSession.calls = [];
  pageSession.send = async method => {
    pageSession.calls.push(method);
    if (method === 'Page.getFrameTree') {
      return {
        frameTree: {
          frame: { id: 'fixture-frame' },
          childFrames: [{ frame: { id: 'fixture-parent' }, childFrames: [{ frame: { id: 'fixture-nested' } }] }],
        },
      };
    }
    if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'fixture-target' } };
    return {};
  };
  pageSession.detach = async () => { assert.equal(pageSession.eventNames().length, 0); };
  session.pageSession = pageSession;
  const context = { pages: () => [page], newCDPSession: async () => pageSession };
  const browser = { contexts: () => [context], newBrowserCDPSession: async () => session, close: async () => {} };
  return { session, pageSession, get activations() { return activations; },
    connect: async () => browser, hold: async () => ({ active: 0 }) };
}

async function makeOpts(name, command = 'fetch') {
  const dir = path.join(temp, name);
  const state = path.join(dir, 'state');
  const out = path.join(dir, 'out');
  await fs.mkdir(dir, { mode: 0o700 });
  await fs.mkdir(state, { mode: 0o700 });
  await fs.mkdir(out, { mode: 0o700 });
  const args = [command, '--cdp-url', 'http://127.0.0.1:61234', '--allowed-url-regex', '^file://', '--state-dir', state, '--hold-sock', path.join(dir, 'mock.sock'), '--json'];
  if (command === 'fetch') args.push('--kind', 'file', '--out-dir', out, '--timeout', '3000', '--stall-timeout', '120');
  return options(args);
}

try {
  const goldSha = createHash('sha256').update('gold-data').digest('hex');

  const hiddenOpts = await makeOpts('hidden-tab');
  const hidden = makeFixture('normal', 'hidden');
  assert.equal((await execute({ ...hiddenOpts, inspect: true }, hidden)).code, 'INSPECT_OK');
  assert.equal(hidden.activations, 0);
  assert.equal((await execute(hiddenOpts, hidden)).code, 'FETCH_OK');
  assert.equal(hidden.activations, 1);

  // 1. Frame lineage, foreign child quarantine, OOPIF parentFrameId, transient download popup
  for (const mode of ['child', 'foreign-child', 'oopif-parent', 'transient-page']) {
    const o = await makeOpts(mode);
    const f = makeFixture(mode);
    const j = await execute(o, f);
    assert.equal(j.code, 'FETCH_OK', `${mode} failed: ${JSON.stringify(j)}`);
    assert.equal(f.activations, 0);
    assert.equal(j.restoredDefault, true);
    assert.equal(j.items[0].sha256, goldSha);
    assert.equal((await fs.stat(j.items[0].originalPath)).mode & 0o777, 0o600);
    assert.deepEqual(f.pageSession.calls, ['Page.enable', 'Page.getFrameTree', 'Target.getTargetInfo']);

    if (mode === 'child' || mode === 'foreign-child') {
      assert.ok(j.frameTrace.some(x => x.event === 'Page.frameAttached' && x.frameId === 'own-child' && x.parentFrameId === 'fixture-nested'));
      assert.ok(j.frameTrace.some(x => x.event === 'Page.frameDetached' && x.frameId === 'own-child'));
      assert.ok(j.frameTrace.some(x => x.event === 'Browser.downloadWillBegin.ownedFrame' && x.frameId === 'own-child'));
    } else if (mode === 'oopif-parent') {
      assert.ok(j.frameTrace.some(x => x.event === 'Target.targetCreated.iframe' && x.frameId === 'own-oopif' && x.parentFrameId === 'fixture-frame'));
      assert.ok(j.frameTrace.some(x => x.event === 'Browser.downloadWillBegin.ownedFrame' && x.frameId === 'own-oopif'));
    } else if (mode === 'transient-page') {
      assert.ok(j.frameTrace.some(x => x.event === 'Target.targetCreated.transientDownloadPage' && x.frameId === 'transient-dl'));
      assert.ok(j.frameTrace.some(x => x.event === 'Browser.downloadWillBegin.ownedTransientPage' && x.frameId === 'transient-dl'));
      assert.ok(j.frameTrace.some(x => x.event === 'Target.targetDestroyed.transientDownloadPage' && x.frameId === 'transient-dl'));
    }

    if (mode !== 'foreign-child') {
      assert.deepEqual(j.foreignDownloads, []);
      assert.deepEqual(await fs.readdir(path.join(o.state, 'staging')), []);
    } else {
      assert.equal(j.foreignDownloads.length, 1);
      assert.equal(j.foreignDownloads[0].frameId, 'other-child');
      assert.equal(await fs.readFile(j.foreignDownloads[0].quarantinePath, 'utf8'), 'foreign-data');
      assert.ok(j.frameTrace.some(x => x.event === 'Target.targetCreated.iframe.rejected' && x.frameId === 'other-child'));
      assert.ok(j.frameTrace.some(x => x.event === 'Page.frameAttached.rejected' && x.frameId === 'other-child'));
    }
  }

  // 2. Slow progress, stall cancel + .crdownload cleanup, canceled download
  for (const mode of ['slow', 'stall', 'cancel']) {
    const o = await makeOpts(mode);
    const f = makeFixture(mode);
    const j = await execute(o, f);
    assert.equal(j.restoredDefault, true);
    assert.equal(j.code, { slow: 'FETCH_OK', stall: 'DOWNLOAD_STALLED', cancel: 'DOWNLOAD_CANCELED' }[mode]);
    if (mode === 'slow') {
      assert.equal(j.items[0].sha256, goldSha);
      assert.ok(f.session.calls.every(x => x[0] !== 'Browser.cancelDownload'));
    }
    if (mode === 'stall') {
      assert.ok(f.session.calls.some(x => x[0] === 'Browser.cancelDownload' && x[1].guid === f.session.guid));
      assert.equal(j.cancelRequests.length, 1);
    }
    assert.deepEqual(await fs.readdir(path.join(o.state, 'staging')), []);
    await assert.rejects(fs.stat(path.join(o.state, 'media-dirty.json')));
  }

  // 3. Restore failure -> dirty refusal -> reset preserving foreign file -> fresh fetch succeeds
  const o = await makeOpts('restore');
  const failRes = await execute(o, makeFixture('restorefail'));
  assert.equal(failRes.ok, false);
  assert.equal(failRes.code, 'DIRTY_STATE_REQUIRES_RESET');
  assert.equal(failRes.restoredDefault, false);

  const mark = JSON.parse(await fs.readFile(path.join(o.state, 'media-dirty.json'), 'utf8'));
  assert.equal(mark.cdp, o.cdp);
  assert.ok(await fs.stat(mark.stage));

  const refused = await execute(o, { connect: async () => assert.fail('dirty state must prevent connect'), hold: async () => {} });
  assert.equal(refused.code, 'DIRTY_STATE_REQUIRES_RESET');

  const manifestFile = path.join(mark.stage, 'manifest.json');
  const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
  manifest.pid = 2147483647;
  await fs.writeFile(manifestFile, JSON.stringify(manifest));
  const stranger = 'unknown-preserve.bin';
  await fs.writeFile(path.join(mark.stage, stranger), 'foreign');

  const resetRes = await execute({ ...o, command: 'reset' }, makeFixture('normal'));
  assert.equal(resetRes.code, 'RESET_OK');
  assert.equal(resetRes.restoredDefault, true);
  await assert.rejects(fs.stat(path.join(o.state, 'media-dirty.json')));
  assert.equal(await fs.readFile(path.join(mark.stage, stranger), 'utf8'), 'foreign');
  assert.deepEqual((await fs.readdir(mark.stage)).sort(), ['manifest.json', stranger].sort());

  const fresh = await execute(o, makeFixture('normal'));
  assert.equal(fresh.code, 'FETCH_OK');

  // 4. Options validation & environment parameterization
  for (const badArgs of [
    ['fetch', '--kind', 'audio'],
    ['fetch', '--kind', 'file', '--allowed-url-regex', '^file://'],
    ['fetch', '--kind', 'file', '--cdp-url', 'https://example.com:9333'],
    ['fetch', '--kind', 'file', '--cdp-url', 'http://127.0.0.1:9333/extra'],
    ['fetch', '--kind', 'file', '--state-dir', '/tmp/override-not-allowed'],
    ['fetch', '--kind', 'file', '--timeout', '300001'],
    ['fetch', '--kind', 'video', '--timeout', '1200001'],
  ]) {
    assert.throws(() => options(badArgs, {}), e => e.code === 'PARAMETER_ERROR', `Expected PARAMETER_ERROR for ${JSON.stringify(badArgs)}`);
  }

  const videoOpts = options(['fetch', '--kind', 'video'], {
    WEB_AI_RELAY_HOME: path.join(temp, 'custom-home'),
    WEB_AI_RELAY_PORT: '9444',
    WEB_AI_RELAY_OUT_DIR: path.join(temp, 'custom-out'),
  });
  assert.equal(videoOpts.cdp, 'http://127.0.0.1:9444');
  assert.equal(videoOpts.timeout, 600000);
  assert.equal(videoOpts.stall, 90000);
  assert.equal(videoOpts.max, 256 * 1024 * 1024);
  assert.ok(videoOpts.out.startsWith(path.join(temp, 'custom-out')));

  console.log('PASS media-cdp.test.mjs (frame lineage, OOPIF, transient popup, stall/cancel, dirty/reset, foreign quarantine, options gates).');
} finally {
  await fs.rm(temp, { recursive: true, force: true });
}
