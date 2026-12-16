#!/usr/bin/env node
// Gemini official media downloader, idle warmup, and timeout recovery.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import {
  absenceProof, attachmentHash, attachmentsMatch, baselineFields, boundIndex, checkPage, conversationId, draftMatches,
  freshId, matchesPrompt, needsLegacyAnchor,
  promptHash, readGeminiDOM, submissionUnverified, urlGate,
} from './gemini-recovery.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(MODULE_DIR, '..', '..');
const DEFAULT_REGEX = '^https://gemini\\.google\\.com/app(?:[/?#]|$)';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RETRY_WINDOW_MS = 30 * 60 * 1000;
const SNAPSHOT_TIMEOUT_MS = 2000;
const TAB_ACTIVATION_TIMEOUT_MS = 2000;
const UPLOAD_TIMEOUT_MS = 30000;
const SEND_READY_TIMEOUT_MS = 5000;
const SEND_RECEIPT_MS = 1500;
const MEDIA_EXTENSION = /\.(?:png|jpe?g|webp|gif|bmp|avif|heic|heif|tiff?|svg|ico|mp4|mov|webm|m4v|avi|mkv|mpe?g|ogv|3gp|wmv)$/i;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const run = (cmd, args, timeout = 20000) =>
  execFileSync(cmd, args, { encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
const exists = async p => {
  try { await fs.lstat(p); return true; }
  catch (e) { if (e.code === 'ENOENT') return false; throw e; }
};
const live = pid => {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code !== 'ESRCH'; }
};
const readJSON = async p => JSON.parse(await fs.readFile(p, 'utf8'));
const atomicJSON = async (p, v) => {
  const t = p + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(t, JSON.stringify(v) + '\n', { mode: 0o600, flag: 'wx' });
    await fs.rename(t, p);
  } finally {
    await fs.rm(t, { force: true });
  }
};
const err = (code, message) => Object.assign(new Error(message || code), { code });
const fail = (code, message) => { throw err(code, message); };
const safeDir = async p => {
  await fs.mkdir(p, { recursive: true, mode: 0o700 });
  const s = await fs.lstat(p);
  if (!s.isDirectory() || s.isSymbolicLink() || (s.mode & 0o077)) {
    fail('UNSAFE_DIRECTORY', 'Directory must be private (0700): ' + p);
  }
  return p;
};
const month = () => {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
};

function getConfig(env = process.env) {
  const home = homedir();
  const relayHome = path.resolve(env.WEB_AI_RELAY_HOME || path.join(home, '.local', 'web-ai-relay'));
  const port = String(env.WEB_AI_RELAY_PORT || '9333').trim();
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    fail('PARAMETER_ERROR', 'Invalid WEB_AI_RELAY_PORT');
  }
  const outRoot = path.resolve(env.WEB_AI_RELAY_OUT_DIR || path.join(home, 'WebAIRelayOutputs'));
  return {
    relayHome,
    port,
    defaultCdp: `http://127.0.0.1:${port}`,
    defaultState: path.join(relayHome, 'state'),
    defaultHold: path.join(relayHome, 'home', '.ai-browser-bridge', 'chrome-hold.sock'),
    outRoot,
    defaultOut: path.join(outRoot, month()),
  };
}

async function loadChromium() {
  const relayHome = process.env.WEB_AI_RELAY_HOME
    ? path.resolve(process.env.WEB_AI_RELAY_HOME)
    : path.join(homedir(), '.local', 'web-ai-relay');
  const candidates = [
    pathToFileURL(path.join(relayHome, 'node_modules', 'playwright-core', 'index.mjs')).href,
    'playwright-core',
    pathToFileURL(path.join(REPO_ROOT, 'node_modules', 'playwright-core', 'index.mjs')).href,
  ];
  let lastError;
  for (const spec of candidates) {
    try {
      const mod = await import(spec);
      if (mod?.chromium) return mod.chromium;
    } catch (e) {
      lastError = e;
    }
  }
  fail('MEDIA_ERROR', 'playwright-core is not available: ' + String(lastError?.message || 'not found'));
}

const SELECTORS = Object.freeze({
  assistant: "model-response, message-content, .model-response-text, .response-content, [data-message-author='assistant']",
  user: "user-query, .query-text, .user-query, [data-message-author='user']",
  generating: 'button[aria-label="Stop response"],button[aria-label*="停止"],.send-button.stop button,[data-generating="true"]',
  control: 'button, a[download], a[target="_blank"], [role="button"]',
  label: /^(?:download(?: (?:original(?: image)?|full[- ]size(?: image)?|image|file|attachment|document|video|mp4|webm|mov|docx|word|xlsx|pptx|png|pdf))?|下载(?:原图|图片|文件|附件|文档|视频|影片|完整尺寸(?:图片)?|高清(?:图片)?)?|下載(?:原圖|圖片|檔案|附件|文件|影片|視頻)?)$/i,
  exportMenuLabel: /^(?:export|导出|匯出|導出)$/i,
  imageMoreMenuLabel: /^(?:more options|更多选项|更多選項|更多)$/i,
  region: 'figure, generated-image, .generated-image, generated-file, generated-file-senna-preview, generated-video, .generated-video, .video-container, attachment-card, [data-media-item], [data-attachment], .attachment-card, .image-container',
  imageRegion: 'generated-image, .generated-image, single-image.generated-image, [data-media-kind="image"]',
  fileRegion: 'generated-file, generated-file-senna-preview',
  videoRegion: 'video, generated-video, .generated-video, .video-container, [data-video-item]',
});

const OBSERVATION = Object.freeze({
  user: SELECTORS.user, assistant: SELECTORS.assistant, generating: SELECTORS.generating,
  fileRegion: SELECTORS.fileRegion, videoRegion: SELECTORS.videoRegion,
  editor: 'rich-textarea .ql-editor, [role="textbox"][contenteditable="true"], div.ql-editor[contenteditable="true"], textarea',
  composer: 'input-area-v2, input-container, .input-area-container, .input-area, .text-input-field, rich-textarea, [data-test-id="composer"], [data-test-id="input-container"]',
  draftAttachment: [
    'uploaded-file, uploaded-file-preview, file-preview, file-preview-container, .uploaded-file, .file-preview, .image-preview, .attachment-chip',
    'uploader-file-preview, .uploader-file-preview, .uploader-file-preview-container, .attachment-preview-wrapper',
    '.file-preview-container, .new-file-preview-container, .preview-image-button, button.cancel-button',
    '[data-test-id*="attachment-preview"], [data-test-id*="file-preview"], [data-test-id="uploaded-file"]',
    'button[aria-label^="Remove file" i], button[aria-label^="Remove attachment" i], button[aria-label^="Remove image" i]',
    'button[aria-label^="移除文件"], button[aria-label^="移除附件"], button[aria-label^="移除图片"]',
  ].join(', '),
  attachmentItem: [
    'uploaded-file, uploaded-file-preview, file-preview, .uploaded-file, .file-preview, .image-preview, .attachment-chip',
    'uploader-file-preview, .uploader-file-preview, .file-preview-container, .new-file-preview-container, .preview-image-button',
    '[data-test-id*="attachment-preview"]:not([data-test-id$="container"]), [data-test-id*="file-preview"]:not([data-test-id$="container"]), [data-test-id="uploaded-file"]',
  ].join(', '),
  uploadProgress: 'upload-spinner, [role="progressbar"], uploaded-file[aria-busy="true"], [data-uploading="true"], mat-progress-spinner, .mat-mdc-progress-spinner',
  sendButton: 'gem-icon-button.send-button.has-input button:not([disabled]):not([aria-disabled="true"])',
  historyDisabled: '[data-history-disabled="true"], [data-test-id="history-disabled"], [data-test-id="temporary-chat-indicator"]',
  emptyHistory: '[data-test-id="empty-conversation-list"], [data-test-id="no-recent-chats"], [data-sidebar-empty="true"]',
});

function options(argv, env = process.env) {
  const cfg = getConfig(env);
  const command = argv[0];
  if (!['fetch', 'reset', 'check', 'submit-draft'].includes(command)) fail('PARAMETER_ERROR', 'Expected fetch, reset, check, or submit-draft');
  let values;
  try {
    ({ values } = parseArgs({
      args: argv.slice(1),
      strict: true,
      allowPositionals: false,
      options: {
        kind: { type: 'string' },
        'cdp-url': { type: 'string' },
        'allowed-url-regex': { type: 'string' },
        'conversation-url': { type: 'string' },
        'out-dir': { type: 'string' },
        'hold-sock': { type: 'string' },
        'state-dir': { type: 'string' },
        timeout: { type: 'string' },
        'stall-timeout': { type: 'string' },
        'max-bytes': { type: 'string' },
        'inspect-only': { type: 'boolean' },
        reload: { type: 'boolean' },
        'reload-if-idle': { type: 'string' },
        'expected-prompt': { type: 'string' },
        json: { type: 'boolean' },
      },
    }));
  } catch (e) {
    fail('PARAMETER_ERROR', e.message);
  }
  const kind = values.kind;
  if (command === 'fetch' && !['image', 'file', 'video'].includes(kind)) {
    fail('PARAMETER_ERROR', 'fetch accepts --kind image|file|video (audio 暂未启用)');
  }
  if (command === 'reset' && ['kind', 'conversation-url', 'out-dir', 'timeout', 'stall-timeout', 'max-bytes', 'inspect-only', 'reload', 'reload-if-idle', 'expected-prompt'].some(k => k in values)) {
    fail('PARAMETER_ERROR', 'reset accepts endpoint, state, hold and json only');
  }
  if (command === 'check' && ['kind', 'out-dir', 'stall-timeout', 'max-bytes', 'inspect-only'].some(k => k in values)) {
    fail('PARAMETER_ERROR', 'check accepts conversation-url, reload, reload-if-idle, expected-prompt, timeout, endpoint, state, hold and json only');
  }
  if (command === 'submit-draft' && ['kind', 'out-dir', 'stall-timeout', 'max-bytes', 'inspect-only', 'reload', 'reload-if-idle'].some(k => k in values)) {
    fail('PARAMETER_ERROR', 'submit-draft accepts conversation-url, expected-prompt, timeout, endpoint, state, hold and json only');
  }
  const cdp = values['cdp-url'] || cfg.defaultCdp;
  const regex = values['allowed-url-regex'] || DEFAULT_REGEX;
  let url;
  try { url = new URL(cdp); } catch { fail('PARAMETER_ERROR', 'Invalid CDP URL'); }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    fail('PARAMETER_ERROR', 'CDP must be an explicit loopback port');
  }
  if (regex !== DEFAULT_REGEX && (regex !== '^file://' || url.port === cfg.port)) {
    fail('PARAMETER_ERROR', 'URL override only allowed for isolated file:// fixture');
  }
  if (url.port !== cfg.port && regex !== '^file://') {
    fail('PARAMETER_ERROR', 'Nonproduction endpoints require isolated file fixture regex');
  }
  if (url.port === cfg.port && (
    (values['state-dir'] && path.resolve(values['state-dir']) !== cfg.defaultState) ||
    (values['hold-sock'] && path.resolve(values['hold-sock']) !== cfg.defaultHold)
  )) {
    fail('PARAMETER_ERROR', 'Production hold/state paths are fixed; overrides are isolated-test only');
  }
  const number = (key, def, max) => {
    const n = values[key] === undefined ? def : Number(values[key]);
    if (!Number.isSafeInteger(n) || n < 1 || n > max) fail('PARAMETER_ERROR', 'Invalid --' + key);
    return n;
  };
  const timeoutDef = command === 'check' || command === 'submit-draft' ? 30000 : kind === 'video' ? 600000 : kind === 'image' ? 180000 : 120000;
  const timeoutMax = kind === 'video' ? 1200000 : 300000;
  const stallDef = kind === 'video' ? 90000 : 60000;
  const maxDef = kind === 'video' ? 256 * 1024 * 1024 : kind === 'image' ? 64 * 1024 * 1024 : 200 * 1024 * 1024;
  const reloadIfIdle = values['reload-if-idle'] === undefined ? null : number('reload-if-idle', 600, 86400);
  return {
    command,
    kind,
    cdp: url.origin,
    regex,
    allowed: new RegExp(regex),
    conversation: values['conversation-url'],
    state: path.resolve(values['state-dir'] || cfg.defaultState),
    out: path.resolve(values['out-dir'] || cfg.defaultOut),
    hold: path.resolve(values['hold-sock'] || cfg.defaultHold),
    timeout: number('timeout', timeoutDef, timeoutMax),
    stall: number('stall-timeout', stallDef, 300000),
    max: number('max-bytes', maxDef, 2 ** 31 - 1),
    inspect: !!values['inspect-only'],
    reload: !!values.reload,
    reloadIfIdle,
    expectedPrompt: values['expected-prompt'],
  };
}

async function holdStatus(sock) {
  if (!await exists(sock)) return { active: 0, listener: false };
  const info = await fs.lstat(sock);
  if (!info.isSocket() || info.isSymbolicLink()) fail('HOLD_BUSY', 'Unexpected hold socket object');
  let pids;
  try {
    pids = run('/usr/sbin/lsof', ['-nP', '-t', sock], 4000).trim().split(/\s+/).filter(Boolean);
  } catch (e) {
    if (e.status === 1 && !String(e.stderr || '').trim()) return { active: 0, listener: false };
    fail('HOLD_BUSY', 'Cannot inspect hold socket');
  }
  pids = [...new Set(pids)];
  if (pids.length !== 1) fail('HOLD_BUSY', 'Hold listener ownership ambiguous');
  let lines;
  try {
    lines = run('/usr/sbin/lsof', ['-nP', '-a', '-p', pids[0], '-U'], 4000).trim().split('\n').slice(1);
  } catch {
    fail('HOLD_BUSY', 'Cannot inspect hold clients');
  }
  // The idle server has one Unix listening socket; any additional open Unix
  // socket is conservatively busy. No test connection to the hold is made.
  const listeners = lines.filter(l => l.endsWith(' ' + sock));
  if (listeners.length !== 1 || lines.length !== 1) fail('HOLD_BUSY', 'Hold has active clients or uncertain socket state');
  return { active: 0, listener: true };
}

async function lease(o) {
  await safeDir(o.state);
  const f = path.join(o.state, 'media-fetch.lock');
  const dirty = path.join(o.state, 'media-dirty.json');
  const guard = path.join(o.state, 'media-reset.lock');
  const id = randomUUID();
  let ownsGuard = false;
  async function create(p) {
    const h = await fs.open(p, 'wx', 0o600);
    try { await h.writeFile(JSON.stringify({ pid: process.pid, id, cdp: o.cdp }) + '\n'); }
    finally { await h.close(); }
  }
  if (o.command !== 'reset') {
    if (o.command === 'fetch' && await exists(dirty)) fail('DIRTY_STATE_REQUIRES_RESET');
    if (await exists(guard)) fail('MEDIA_BUSY', 'Reset guard exists');
  } else {
    try { await create(guard); ownsGuard = true; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      fail('MEDIA_BUSY', 'Reset guard exists; inspect stale guard before recovery');
    }
  }
  try {
    try { await create(f); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let old;
      try { old = await readJSON(f); } catch { fail('MEDIA_BUSY', 'Uncertain lock ownership; preserve lock'); }
      if (!Number.isSafeInteger(old.pid) || old.pid < 1 || !UUID.test(old.id || '')) {
        fail('MEDIA_BUSY', 'Invalid lock identity; preserve lock');
      }
      if (live(old.pid)) fail('MEDIA_BUSY');
      if (o.command !== 'reset') fail('DIRTY_STATE_REQUIRES_RESET', 'Stale task lock');
      if (old.cdp && old.cdp !== o.cdp) fail('DIRTY_STATE_REQUIRES_RESET', 'Reset must use original endpoint');
      await fs.unlink(f);
      try { await create(f); }
      catch (e2) { if (e2.code === 'EEXIST') fail('MEDIA_BUSY'); throw e2; }
    }
  } catch (e) {
    if (ownsGuard) await fs.unlink(guard);
    throw e;
  }
  return {
    id,
    dirty,
    async release() {
      const owner = await readJSON(f).catch(() => null);
      if (owner?.id === id) await fs.unlink(f);
      if (ownsGuard) await fs.unlink(guard);
    },
  };
}

async function selectPage(browser, o, result, checking = false) {
  const pages = browser.contexts().flatMap(c => c.pages().filter(p => !p.isClosed()).map(p => ({ c, p })));
  const candidates = pages.filter(({ p }) => o.allowed.test(p.url()));
  if (checking && candidates.length === 0) {
    candidates.push(...pages.filter(({ p }) => urlGate(p.url()) || /^https:\/\/gemini\.google\.com\/(?:[?#]|$)/.test(p.url())));
  }
  if (candidates.length !== 1) fail('TAB_COUNT_INVALID', 'Expected exactly one matching tab, found ' + candidates.length);
  const { c, p } = candidates[0];
  result.conversationUrl = p.url();
  if (!checking && o.conversation !== undefined && o.conversation !== p.url()) fail('CONVERSATION_MISMATCH');
  return { context: c, page: p };
}

async function readAttempts(o) {
  try {
    const data = await readJSON(path.join(o.state, 'gemini-attempts.json'));
    if (data.version !== 1 || !Array.isArray(data.attempts) || !data.active) fail('ATTEMPT_STATE_INVALID');
    return data;
  } catch (e) {
    if (e.code === 'ENOENT') return { version: 1, active: {}, attempts: [] };
    fail('ATTEMPT_STATE_INVALID', 'Gemini attempt state could not be read');
  }
}

// Only short filesystem transactions hold this lock. A contended or abandoned
// lock fails closed; a process never removes another process's lock.
async function editAttempts(o, edit) {
  await safeDir(o.state);
  const file = path.join(o.state, 'gemini-attempts.lock');
  const end = Date.now() + 1000;
  let lock;
  while (!lock) {
    try { lock = await fs.open(file, 'wx', 0o600); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (Date.now() >= end) fail('ATTEMPT_STATE_BUSY');
      await sleep(20);
    }
  }
  try {
    await lock.writeFile(JSON.stringify({ pid: process.pid }) + '\n');
    const data = await readAttempts(o);
    const result = edit(data);
    await atomicJSON(path.join(o.state, 'gemini-attempts.json'), data);
    return result;
  } finally {
    await lock.close();
    await fs.unlink(file);
  }
}

const recentAttempt = a => Date.now() - (a.resendAt || a.ts) <= RETRY_WINDOW_MS;
const attemptFor = (o, a) => a.cdp === o.cdp && recentAttempt(a);
const historyHash = s => createHash('sha256').update(s.historyKey).digest('hex');

async function selectAttempt(o, currentUrl) {
  const data = await readAttempts(o);
  let candidates = data.attempts.filter(a => attemptFor(o, a));
  const active = candidates.find(a => a.attemptId === data.active[o.cdp]);
  if (o.conversation) {
    const id = conversationId(o.conversation);
    candidates = candidates.filter(a => a.preUrl === o.conversation || (id && [a.preConversationId, a.observedConversationId].includes(id)));
    if (active?.baselineCaptured && active.isNew && !active.observedConversationId && o.conversation === currentUrl && freshId(active, id) && !candidates.includes(active)) {
      candidates.push(active);
    }
  }
  if (o.expectedPrompt) {
    const hash = promptHash(o.expectedPrompt);
    const exact = candidates.filter(a => a.promptHash === hash);
    candidates = exact.length ? exact : candidates.filter(a => matchesPrompt(o.expectedPrompt, [a.prompt], true));
    if (candidates.length > 1) fail('AMBIGUOUS_ATTEMPT', 'Expected prompt matches more than one recent attempt');
    return candidates[0] || null;
  }
  return candidates.find(a => a.attemptId === data.active[o.cdp]) || (o.conversation ? candidates.at(-1) : null);
}

async function updateAttempt(o, attempt, patch, activate = false) {
  return editAttempts(o, data => {
    const current = data.attempts.find(a => a.attemptId === attempt.attemptId && a.cdp === o.cdp);
    if (!current || current.resendCount !== attempt.resendCount) fail('ATTEMPT_CHANGED');
    const confirmed = current.serverConfirmed || patch.serverConfirmed === true;
    const observed = current.observedConversationId || patch.observedConversationId || null;
    Object.assign(current, patch, { serverConfirmed: confirmed, observedConversationId: observed });
    if (confirmed || observed || submissionUnverified(current)) current.dropVerified = null;
    if (activate) data.active[o.cdp] = current.attemptId;
    return current;
  });
}

const defaultConnect = async (endpoint, timeout = 10000) => {
  const chromium = await loadChromium();
  return chromium.connectOverCDP(endpoint, { isLocal: true, noDefaults: true, timeout });
};

async function bounded(work, ms) {
  let timer;
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      timer = setTimeout(() => reject(err('SNAPSHOT_TIMEOUT')), ms);
    })]);
  } finally { clearTimeout(timer); }
}

async function ensureGeminiTabVisible(page) {
  const url = page.url();
  const deadline = Date.now() + TAB_ACTIVATION_TIMEOUT_MS;
  const remaining = () => Math.max(0, deadline - Date.now());
  const visibility = () => bounded(page.evaluate(function readTabVisibility() {
    return document.visibilityState;
  }), Math.max(1, remaining())).catch(() => fail('TAB_NOT_VISIBLE'));
  if (await visibility() !== 'hidden') return;
  const tab = typeof page.bringToFront === 'function' ? page : page.page;
  if (!tab?.bringToFront || page.url() !== url || !remaining()) fail('TAB_NOT_VISIBLE');
  await bounded(tab.bringToFront(), remaining()).catch(() => fail('TAB_NOT_VISIBLE'));
  while (remaining() && page.url() === url) {
    if (await visibility() === 'visible' && page.url() === url) return;
    await sleep(Math.min(50, remaining()));
  }
  fail('TAB_NOT_VISIBLE');
}

async function snapshot(page, extra = {}, timeout = SNAPSHOT_TIMEOUT_MS) {
  const url = page.url();
  const gate = urlGate(url);
  if (gate) return { url, gate };
  return bounded(page.evaluate(readGeminiDOM, { ...OBSERVATION, ...extra }), timeout);
}

async function requireIdle(hold, sock) {
  if ((await hold(sock))?.active > 0) fail('HOLD_BUSY', 'Hold has active clients');
}

function canDispatch(a) {
  if (!a) fail('ATTEMPT_CHANGED');
  if (a.serverConfirmed) fail('ALREADY_SERVER_CONFIRMED');
}

function canReserve(a) {
  canDispatch(a);
  if (a.resendCount >= 1) fail('RESEND_LIMIT_REACHED');
  if (a.isNew && a.observedConversationId) fail('OBSERVED_CONVERSATION_EXISTS');
  if (submissionUnverified(a)) fail('SUBMISSION_UNVERIFIED');
}

function spendResend(a, proof) {
  Object.assign(a, {
    resendCount: 1, resendAt: Date.now(), resendProof: proof, dropVerified: null,
    reloadedAfterSend: false, lastProgressHash: null, stagnantChecks: 0,
  });
}

function unusedResend(a) {
  return a.resendCount >= 1 && !submissionUnverified(a) && !a.serverConfirmed && !a.observedConversationId;
}

async function reserveResend(o, attempt, proof) {
  return editAttempts(o, data => {
    const a = data.attempts.find(r => r.attemptId === attempt.attemptId && attemptFor(o, r));
    canReserve(a);
    if (!proof || a.dropVerified !== proof) fail('RESEND_NOT_VERIFIED');
    spendResend(a, proof);
    data.active[o.cdp] = a.attemptId;
    return a;
  });
}

async function claimSubmission(o, attemptId, draftProof) {
  await editAttempts(o, data => {
    const a = data.attempts.find(r => r.attemptId === attemptId && attemptFor(o, r));
    if (draftProof !== undefined) {
      canReserve(a);
      if (!draftProof) fail('RESEND_NOT_VERIFIED');
      spendResend(a, draftProof);
    } else {
      canDispatch(a);
      if (a.isNew && a.observedConversationId) fail('OBSERVED_CONVERSATION_EXISTS');
      if (submissionUnverified(a)) fail('SUBMISSION_UNVERIFIED');
    }
    // Reserve before crossing the browser boundary. A crash or lost reply
    // cannot establish that the gesture was skipped.
    a.submissionMayHaveOccurred = true;
    a.dropVerified = null;
    data.active[o.cdp] = attemptId;
  });
}

async function claimGeminiSubmission(page, attemptId) {
  try {
    await claimSubmission(options(['check']), attemptId);
  } catch (e) { throw guardError(e, page.url()); }
}

async function observeConversation(o, a, s) {
  const id = conversationId(s.url);
  if (a.baselineCaptured && a.isNew && !a.observedConversationId && freshId(a, id)) {
    return updateAttempt(o, a, { observedConversationId: id });
  }
  return a;
}

function guardError(e, conversationUrl) {
  const code = String(e.code || 'RESEND_NOT_VERIFIED');
  // Upstream transports the message of a hold error verbatim. Keep prompts,
  // draft text, and filesystem paths out of that diagnostic.
  return err(code, JSON.stringify({ ok: false, code: `RELAY_${/^[A-Z_]+$/.test(code) ? code : 'ATTEMPT_STATE_ERROR'}`, conversationUrl }));
}

// The CLI wrapper enables this at the hold-client boundary, after the upstream
// parser has resolved the actual prompt (including positional/interactive input).
async function guardGeminiAsk(request, deps = {}) {
  const { prompt, limits, target } = request;
  let url = null;
  try {
    const o = options(['check', `--cdp-url=${limits.cdpUrl}`]);
    const hash = promptHash(prompt);
    const intent = createHash('sha256').update(JSON.stringify([limits.startNew, limits.conversationId, target])).digest('hex');
    const { attempt, fresh } = await editAttempts(o, data => {
      data.attempts = data.attempts.filter(recentAttempt);
      const earlier = data.attempts.find(a => a.cdp === o.cdp && a.promptHash === hash);
      if (earlier) return { attempt: earlier, fresh: false };
      const a = {
        attemptId: randomUUID(), cdp: o.cdp, promptHash: hash, prompt, intent, ts: Date.now(), isNew: limits.startNew,
        preUrl: null, preConversationId: null, prevLastUserText: null, sidebarBaseline: [],
        baselineCaptured: false, observedConversationId: null, serverConfirmed: false, resendCount: 0,
        submissionMayHaveOccurred: false,
        expectedAttachments: target?.tools?.filePaths?.length || 0,
        attachmentIntent: attachmentHash(target?.tools?.filePaths || []),
        lastProgressHash: null, stagnantChecks: 0, reloadCount: 0, reloadedAfterSend: false, dropVerified: null,
      };
      data.attempts.push(a);
      if (!data.attempts.some(r => r.attemptId === data.active[o.cdp])) data.active[o.cdp] = a.attemptId;
      return { attempt: a, fresh: true };
    });
    if (fresh) return attempt.attemptId;
    url = attempt.observedConversationId ? `https://gemini.google.com/app/${attempt.observedConversationId}` : attempt.preUrl;
    canReserve(attempt);
    if (prompt !== attempt.prompt) fail('RESEND_PROMPT_MISMATCH');
    if (intent !== attempt.intent) fail('RESEND_CONTEXT_MISMATCH');
    if (!attempt.dropVerified) fail('RESEND_NOT_VERIFIED');
    const lock = await lease(o);
    let browser;
    try {
      await requireIdle(deps.hold || holdStatus, o.hold);
      browser = await (deps.connect || defaultConnect)(o.cdp, SNAPSHOT_TIMEOUT_MS);
      const { page } = await selectPage(browser, o, {}, true);
      const s = await snapshot(page, { legacyAnchor: needsLegacyAnchor(attempt) });
      url = s.url;
      const a = await observeConversation(o, attempt, s);
      const index = s.gate ? -2 : boundIndex(a, s);
      if (index >= 0 && a.reloadedAfterSend && (!a.isNew || a.observedConversationId === conversationId(s.url) && !!a.observedConversationId)) {
        await updateAttempt(o, a, { serverConfirmed: true, observedTurnKey: s.turns[index].key });
        fail('ALREADY_SERVER_CONFIRMED');
      }
      canReserve(a);
      const proof = s.gate ? null : absenceProof(a, s);
      if (!proof || proof !== a.dropVerified) {
        await updateAttempt(o, a, { dropVerified: null });
        fail(s.gate || 'RESEND_NOT_VERIFIED');
      }
      return (await reserveResend(o, a, proof)).attemptId;
    } finally {
      if (browser) await browser.close().catch(() => {});
      await lock.release();
    }
  } catch (e) { throw guardError(e, url); }
}

const hasComposerDraft = s => !!s.drafts?.length || s.hasDraftAttachment || s.pendingUpload;

async function geminiDraftPresent(page) {
  const o = options(['check']);
  if (!o.allowed.test(page.url())) return false;
  const s = await snapshot(page, { baseline: true }).catch(() => null);
  if (s?.gate) throw guardError(err(s.gate), s.url);
  return !s || !!hasComposerDraft(s);
}

async function readAskPage(page, o, attempt, { checkSend, activateTab = false } = {}) {
  if (activateTab && o.allowed.test(page.url())) await ensureGeminiTabVisible(page);
  const s = await snapshot(page, { baseline: true, legacyAnchor: needsLegacyAnchor(attempt), checkSend }).catch(() => null);
  if (s?.gate) fail(s.gate);
  if (!s?.editorReady || !o.allowed.test(s.url) || s.generating) fail('PRE_SEND_UNVERIFIED');
  return s;
}

async function loadAskAttempt(o, attemptId) {
  const a = (await readAttempts(o)).attempts.find(r => r.attemptId === attemptId && attemptFor(o, r));
  canDispatch(a);
  if (a.isNew && a.observedConversationId) fail('OBSERVED_CONVERSATION_EXISTS');
  if (submissionUnverified(a)) fail('SUBMISSION_UNVERIFIED');
  return a;
}

async function releaseUnusedResend(page, o, attempt) {
  const s = await snapshot(page, { baseline: true, legacyAnchor: needsLegacyAnchor(attempt) });
  if (s.gate || s.url !== page.url() || !o.allowed.test(s.url)) return;
  const proof = absenceProof(attempt, s);
  if (!proof || proof !== attempt.resendProof) return;
  await editAttempts(o, data => {
    const current = data.attempts.find(a => a.attemptId === attempt.attemptId && attemptFor(o, a));
    if (!current || !unusedResend(current) || current.resendProof !== proof) return;
    // Retire the failed dispatch ID so a late caller cannot claim its gesture.
    current.attemptId = randomUUID();
    Object.assign(current, {
      resendCount: 0, resendProof: null, dropVerified: proof, reloadedAfterSend: true,
      preparedHistoryHash: null, attachmentBatchHash: null,
    });
    if (data.active[o.cdp] === attempt.attemptId) data.active[o.cdp] = current.attemptId;
  });
}

async function preSendFailure(page, o, attempt, error) {
  if (attempt && unusedResend(attempt)) await releaseUnusedResend(page, o, attempt).catch(() => {});
  return guardError(error, page.url());
}

// Capture history on the selected page before any tool or upload mutates it.
async function recordGeminiBaseline(page, attemptId) {
  const o = options(['check']);
  let a;
  try {
    a = await loadAskAttempt(o, attemptId);
    const s = await readAskPage(page, o, a, { activateTab: true });
    if (hasComposerDraft(s)) fail('DRAFT_PRESENT');
    let baseline = {};
    if (a.resendCount > 0) {
      const updated = await observeConversation(o, a, s);
      if (updated.observedConversationId) fail('OBSERVED_CONVERSATION_EXISTS');
      if (absenceProof(updated, s) !== updated.resendProof) fail('RESEND_NOT_VERIFIED');
    } else {
      baseline = baselineFields(s, a.isNew);
    }
    await updateAttempt(o, a, { ...baseline, preparedHistoryHash: historyHash(s), attachmentBatchHash: null }, true);
    await atomicJSON(path.join(o.state, 'last-used.json'), { ts: Date.now(), url: s.url }).catch(() => {});
  } catch (e) { throw await preSendFailure(page, o, a, e); }
}

async function preparedAskPage(page, o, a, observation) {
  const s = await readAskPage(page, o, a, observation);
  if (a.resendCount > 0) {
    const updated = await observeConversation(o, a, s);
    if (updated.observedConversationId) fail('OBSERVED_CONVERSATION_EXISTS');
    if (absenceProof(updated, s, { draft: true }) !== updated.resendProof) fail('RESEND_NOT_VERIFIED');
  }
  if (!a.baselineCaptured || a.preparedHistoryHash !== historyHash(s)) fail('PRE_SEND_UNVERIFIED');
  return s;
}

async function verifyGeminiPreSend(page, attemptId, { filled = false } = {}) {
  const o = options(['check']);
  let a;
  try {
    a = await loadAskAttempt(o, attemptId);
    const s = await preparedAskPage(page, o, a);
    requireSendDraft(a, s, filled);
    return s;
  } catch (e) { throw await preSendFailure(page, o, a, e); }
}

function requireSendDraft(a, s, filled) {
  if (filled ? !s.drafts.some(text => promptHash(text) === a.promptHash) : s.drafts.length > 0) fail('DRAFT_PRESENT');
  if (!attachmentsMatch(a, s)) fail(a.expectedAttachments ? 'UPLOAD_INCOMPLETE' : 'DRAFT_PRESENT');
}

async function findUploadSlot(page, file, fallback) {
  const input = 'input[type="file"]';
  const media = '[accept*="image/"]';
  const selectors = MEDIA_EXTENSION.test(path.extname(file))
    ? [`uploader > ${input}${media}`, `${input}${media}`]
    : [`uploader > ${input}:not(${media})`, `images-files-uploader ${input}`];
  for (const selector of selectors) {
    if (await page.count(selector) === 1) return { selector, missing: false };
  }
  const count = await page.count(fallback);
  return { selector: count === 1 ? fallback : null, missing: count === 0 };
}

async function uploadGeminiAttachments(page, attemptId, files, menu, { now = Date.now, sleep: wait = sleep } = {}) {
  const o = options(['check']);
  let a;
  try {
    a = await loadAskAttempt(o, attemptId);
    if (!files.length || files.length !== a.expectedAttachments || attachmentHash(files) !== a.attachmentIntent) {
      fail('UPLOAD_INCOMPLETE');
    }
    await Promise.all(files.map(file => fs.access(file))).catch(() => fail('UPLOAD_INCOMPLETE'));
    const initial = await preparedAskPage(page, o, a, { activateTab: true });
    if (hasComposerDraft(initial)) fail('DRAFT_PRESENT');
    let previous = [];
    let ownMenu = false;
    const read = async () => {
      const s = await preparedAskPage(page, o, a);
      if (s.drafts.length) fail('DRAFT_PRESENT');
      return s;
    };
    try {
      const batchDeadline = now() + UPLOAD_TIMEOUT_MS * files.length;
      for (const file of files) {
        const deadline = Math.min(batchDeadline, now() + UPLOAD_TIMEOUT_MS);
        let slot = await findUploadSlot(page, file, menu.selector);
        if (slot.missing && !await menu.isOpen()) {
          if (!await menu.toggle()) fail('UPLOAD_INCOMPLETE');
          ownMenu = true;
          slot = await findUploadSlot(page, file, menu.selector);
        }
        while (slot.missing && now() < deadline) {
          await read();
          await wait(Math.min(200, Math.max(0, deadline - now())));
          slot = await findUploadSlot(page, file, menu.selector);
        }
        const before = await read();
        if (before.pendingUpload || attachmentHash(before.attachmentKeys) !== attachmentHash(previous) ||
            (!previous.length && before.hasDraftAttachment)) fail('UPLOAD_INCOMPLETE');
        const remaining = deadline - now();
        if (remaining <= 0 || !slot.selector || await page.count(slot.selector) !== 1 ||
            !await page.setInputFiles(slot.selector, [file], remaining).catch(() => false)) fail('UPLOAD_INCOMPLETE');
        let observed;
        while (now() < deadline) {
          const s = await read();
          const keys = s.attachmentKeys;
          if (!s.pendingUpload && keys.length === previous.length + 1 &&
              new Set(keys).size === keys.length && previous.every(key => keys.includes(key))) {
            observed = keys;
            break;
          }
          await wait(Math.min(200, Math.max(0, deadline - now())));
        }
        if (!observed) fail('UPLOAD_INCOMPLETE');
        previous = observed;
      }
    } finally {
      if (ownMenu && page.url() === initial.url) {
        // Preserve the original failure and draft if the menu changed meanwhile.
        const live = await snapshot(page, { baseline: true }).catch(() => null);
        if (live && !live.gate && live.url === initial.url) {
          await menu.isOpen().then(open => open && menu.toggle()).catch(() => {});
        }
      }
    }
    const final = await read();
    const batchHash = attachmentHash(previous);
    if (final.pendingUpload || attachmentHash(final.attachmentKeys) !== batchHash) fail('UPLOAD_INCOMPLETE');
    await updateAttempt(o, a, { attachmentBatchHash: batchHash });
  } catch (e) { throw await preSendFailure(page, o, a, e); }
}

async function waitGeminiReceipt(page, a, before, { now = Date.now, sleep: wait = sleep }) {
  const deadline = now() + SEND_RECEIPT_MS;
  while (now() < deadline) {
    const s = await snapshot(page, { baseline: true }, Math.min(SNAPSHOT_TIMEOUT_MS, deadline - now())).catch(() => null);
    if (s?.gate) break;
    if (s) {
      const id = conversationId(s.url);
      const samePage = s.url === before.url;
      const newId = a.isNew && freshId(a, id) ? id : undefined;
      if (!samePage && !newId && (!id || id !== conversationId(before.url))) break;
      if (boundIndex(a, s, undefined, newId) >= 0) return;
      // Clearing or generating in another conversation does not acknowledge this send.
      if (samePage && (s.generating || (s.editorReady && !hasComposerDraft(s)))) return;
    }
    await wait(Math.min(100, Math.max(0, deadline - now())));
  }
  fail('SUBMISSION_UNVERIFIED');
}

async function sendGeminiAttachmentPrompt(page, attemptId, prompt, deps = {}) {
  const o = options(['check']);
  const now = deps.now || Date.now;
  const wait = deps.sleep || sleep;
  let beforeClaim;
  try {
    const a = await loadAskAttempt(o, attemptId);
    beforeClaim = a;
    const initial = await preparedAskPage(page, o, a, { activateTab: true });
    if (!a.expectedAttachments || promptHash(prompt) !== a.promptHash) fail('PRE_SEND_UNVERIFIED');
    requireSendDraft(a, initial, false);
    if (!await page.fill([OBSERVATION.editor], prompt, SEND_READY_TIMEOUT_MS).catch(() => false)) fail('PRE_SEND_UNVERIFIED');
    const deadline = now() + SEND_READY_TIMEOUT_MS;
    let ready;
    while (now() < deadline) {
      const s = await preparedAskPage(page, o, a, { checkSend: true });
      requireSendDraft(a, s, true);
      if (s.sendReady) {
        ready = s;
        break;
      }
      await wait(Math.min(100, Math.max(0, deadline - now())));
    }
    if (!ready) fail('PRE_SEND_UNVERIFIED');
    beforeClaim = null;
    await claimSubmission(o, attemptId);
    // This evaluation checks the same conversation, draft and live button in
    // the same browser task as the click. A lost evaluation reply is ambiguous.
    const clicked = await snapshot(page, { baseline: true, submitProof: ready.draftProof })
      .catch(() => fail('SUBMISSION_UNVERIFIED'));
    if (clicked !== true) fail(clicked?.gate || 'PRE_SEND_UNVERIFIED');
    await waitGeminiReceipt(page, a, ready, deps);
  } catch (e) { throw await preSendFailure(page, o, beforeClaim, e); }
}

async function submitDraft(page, o, result, attempt, deps) {
  const url = page.url();
  if (attempt && o.allowed.test(url) && (o.conversation === undefined || o.conversation === url)) {
    await ensureGeminiTabVisible(page);
  }
  const initial = await snapshot(page, { checkSend: true });
  result.conversationUrl = initial.url;
  if (initial.gate) fail(initial.gate);
  if (o.conversation !== undefined && o.conversation !== initial.url) fail('CONVERSATION_MISMATCH');
  if (attempt) attempt = await observeConversation(o, attempt, initial);
  canReserve(attempt);
  if (!draftMatches(attempt, initial)) fail('DRAFT_NOT_VERIFIED');
  if (!initial.sendReady) fail('DRAFT_CHANGED_OR_SEND_UNAVAILABLE');
  const stabilityMs = deps.stableMs ?? 2500;
  if (o.timeout <= stabilityMs) fail('STABILITY_CHECK_TIMED_OUT');
  await (deps.sleep || sleep)(stabilityMs);
  const final = await snapshot(page, { checkSend: true });
  result.conversationUrl = final.url;
  attempt = await observeConversation(o, attempt, final);
  canReserve(attempt);
  if (final.gate) fail(final.gate);
  const proof = absenceProof(attempt, final, { draft: true });
  if (!draftMatches(attempt, final) || proof !== absenceProof(attempt, initial, { draft: true }) || final.draftProof !== initial.draftProof) fail('DRAFT_NOT_VERIFIED');
  if (!final.sendReady) fail('DRAFT_CHANGED_OR_SEND_UNAVAILABLE');
  await requireIdle(deps.hold || holdStatus, o.hold);
  await claimSubmission(o, attempt.attemptId, proof);
  const submitted = await snapshot(page, { submitProof: final.draftProof }).catch(() => fail('SUBMISSION_UNVERIFIED'));
  if (submitted !== true) fail(submitted?.gate || 'DRAFT_CHANGED_OR_SEND_UNAVAILABLE');
  if (attempt.expectedAttachments) await waitGeminiReceipt(page, attempt, final, deps);
  Object.assign(result, { ok: true, code: 'DRAFT_SUBMITTED', state: 'STILL_GENERATING', attemptId: attempt.attemptId, resendCount: 1, safeToResend: false });
}

async function scope(page, o, deadline) {
  while (Date.now() < deadline) {
    const h = await page.evaluateHandle(({ assistant, user, generating }) => {
      const visible = e => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden';
      if ([...document.querySelectorAll(generating)].some(visible)) return null;
      const roots = [...document.querySelectorAll(assistant)].filter(e => !e.parentElement?.closest(assistant) && !e.closest(user) && visible(e));
      const last = roots.at(-1);
      if (!last) return null;
      const latest = [...document.querySelectorAll(user)].filter(e => !e.parentElement?.closest(user) && visible(e)).at(-1);
      if (latest && (last.compareDocumentPosition(latest) & Node.DOCUMENT_POSITION_FOLLOWING)) return null;
      return last;
    }, SELECTORS);
    const el = h.asElement();
    if (el) return el;
    await h.dispose();
    if (o.inspect) fail('STILL_GENERATING', 'No completed response');
    await sleep(Math.min(200, Math.max(1, deadline - Date.now())));
  }
  fail('STILL_GENERATING', 'No completed last response before timeout');
}

async function discover(root, o, hover) {
  // A stable last-response handle and exact bounded element handles, never
  // page-wide button clicks. Hover dispatches DOM events, no OS cursor/focus.
  if (hover) {
    await root.evaluate((r, s) => {
      const targets = [r, ...r.querySelectorAll(`${s.region}, ${s.imageRegion}, img, video`)].filter(e => e.isConnected);
      for (const node of targets) {
        for (const name of ['pointerover', 'mouseover', 'mouseenter', 'pointerenter']) {
          node.dispatchEvent(new MouseEvent(name, { bubbles: name.endsWith('over'), view: window }));
        }
      }
    }, SELECTORS);
  }
  if (hover) await sleep(180);
  const handles = await root.$$(SELECTORS.control);
  const selector = {
    ...SELECTORS, handles, label: SELECTORS.label.source, exportMenuLabel: SELECTORS.exportMenuLabel.source,
    imageMoreMenuLabel: SELECTORS.imageMoreMenuLabel.source,
  };
  const rows = await root.evaluate((r, s) => {
    const re = new RegExp(s.label, 'i');
    const exportRe = new RegExp(s.exportMenuLabel, 'i');
    const imageMoreRe = new RegExp(s.imageMoreMenuLabel, 'i');
    const visible = e =>
      e.getClientRects().length > 0 &&
      getComputedStyle(e).visibility !== 'hidden' &&
      getComputedStyle(e).display !== 'none' &&
      getComputedStyle(e).opacity !== '0';
    const images = [...r.querySelectorAll('img')].filter(i => i.naturalWidth > 0 && i.naturalHeight > 0 && !i.closest(s.fileRegion));
    const dimensions = img => ({ width: img.naturalWidth, height: img.naturalHeight });
    const data = [], directDownloads = [], imageMenus = [];
    for (let i = 0; i < s.handles.length; i++) {
      const e = s.handles[i];
      if (!e.isConnected || !r.contains(e) || e.disabled || e.getAttribute('aria-disabled') === 'true') continue;
      const inFileCard = e.closest(s.fileRegion);
      const txt = (e.textContent || '').trim();
      if (inFileCard) {
        const hasExportIcon = Boolean(e.closest('gem-button[fonticonname="file_export"]') || e.querySelector('mat-icon[fonticon="file_export"]'));
        const isExportTrigger = (exportRe.test(txt) || hasExportIcon) && (e.getAttribute('aria-haspopup') === 'true' || Boolean(e.getAttribute('aria-controls')));
        if (isExportTrigger) {
          const cardTitle = inFileCard.querySelector('.title[title]')?.getAttribute('title') || null;
          data.push({
            index: i,
            label: txt || 'Export',
            visible: visible(e),
            kind: 'file',
            action: 'export-menu-download',
            menuId: e.getAttribute('aria-controls') || null,
            natural: null,
            suggestedFilename: cardTitle,
            region: inFileCard.tagName,
          });
          continue;
        }
      }
      const labels = ['aria-label', 'title', 'mattooltip', 'data-tooltip'].map(n => e.getAttribute(n)?.trim() || '');
      if (txt.length <= 100) labels.push(txt);
      const label = labels.find(x => re.test(x));
      if (!label && !e.hasAttribute('download')) {
        const card = e.closest(s.imageRegion);
        if (!card || !r.contains(card) || inFileCard || !visible(e)) continue;
        const menuLabel = labels.find(x => imageMoreRe.test(x));
        const menuIcon = ['menu', 'true'].includes(e.getAttribute('aria-haspopup')) &&
          e.querySelector('mat-icon[fonticon="more_horiz"], mat-icon[fonticon="more_vert"]');
        if (menuLabel || menuIcon) imageMenus.push({ index: i, label: menuLabel || 'More options', card, trigger: e });
        continue;
      }
      let natural = null;
      if (!inFileCard) {
        for (let p = e.parentElement; p && r.contains(p); p = p.parentElement) {
          const imgs = [...p.querySelectorAll('img')].filter(im => images.includes(im));
          if (imgs.length === 1) { natural = dimensions(imgs[0]); break; }
          if (imgs.length > 1) break;
        }
      }
      const candidate = e.closest(s.region);
      const isVideo = /\b(?:video|mp4|webm|mov)\b|视频|影片|視頻/i.test(label || '') || Boolean(e.closest(s.videoRegion)) || Boolean(candidate && candidate.querySelector('video'));
      const isImage = !isVideo && !inFileCard && (/image|原图|图片|原圖|圖片/i.test(label || '') || !!natural);
      if (!natural && isImage && images.length === 1) natural = dimensions(images[0]);
      const isVisible = visible(e);
      if (isVisible) directDownloads.push(e);
      data.push({
        index: i,
        label: label || 'download attribute',
        visible: isVisible,
        kind: isVideo ? 'video' : isImage ? 'image' : 'file',
        action: 'click',
        natural,
        suggestedFilename: e.getAttribute('download') || null,
        region: candidate?.tagName || null,
      });
    }
    const menuCards = new Set();
    for (const { index, label, card, trigger } of imageMenus) {
      if (menuCards.has(card) || directDownloads.some(e => card.contains(e))) continue;
      const image = images.find(i => card.contains(i) && i.naturalWidth >= 256 && i.naturalHeight >= 256);
      if (!image) continue;
      menuCards.add(card);
      data.push({
        index,
        label,
        visible: true,
        kind: 'image',
        action: 'image-menu-download',
        menuId: trigger.getAttribute('aria-controls') || null,
        natural: dimensions(image),
        suggestedFilename: null,
        region: card.tagName,
      });
    }
    return { controls: data.sort((a, b) => a.index - b.index), images: images.map(dimensions) };
  }, selector);
  rows.selected = rows.controls.filter(c => c.visible && c.kind === o.kind);
  return { rows, handles };
}

async function clickMenuDownload(page, root, handle, entry, deadline) {
  const url = page.url();
  const image = entry.action === 'image-menu-download';
  const menuId = await handle.evaluate((el, { r, imageRegion }) => {
    if (!el.isConnected || !r.isConnected || !r.contains(el) || el.disabled || el.getAttribute('aria-disabled') === 'true' ||
        (imageRegion && !r.contains(el.closest(imageRegion)))) {
      throw Error('Stale download menu control');
    }
    const id = el.getAttribute('aria-controls');
    const existing = id && document.getElementById(id);
    const open = el.getAttribute('aria-expanded') === 'true' || (existing && existing.getClientRects().length > 0 &&
      getComputedStyle(existing).visibility !== 'hidden' && getComputedStyle(existing).display !== 'none');
    if (!open) el.click();
    return el.getAttribute('aria-controls') || id;
  }, { r: root, imageRegion: image ? SELECTORS.imageRegion : null });
  const menuDeadline = Math.min(deadline, Date.now() + 2500);
  try {
    while (Date.now() < menuDeadline) {
      if (page.url() !== url) fail('CONVERSATION_MISMATCH');
      const clicked = await bounded(page.evaluate(({ id, image, menuDeadline }) => {
        const visible = e => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden' &&
          getComputedStyle(e).display !== 'none' && getComputedStyle(e).opacity !== '0';
        const linked = id && document.getElementById(id);
        const menus = linked ? [linked].filter(visible) : [...document.querySelectorAll(
          '.cdk-overlay-container [role="menu"], gem-menu[role="menu"][data-visible="true"]',
        )].filter(visible);
        if (menus.length !== 1) return false;
        const text = it => (it.textContent || '').trim();
        const excluded = image ? /drive|docs|copy|share|animate|云端|雲端|复制|複製|分享|动画|動畫/i : /drive|docs|云端|雲端/i;
        const items = [...menus[0].querySelectorAll('button[role="menuitem"], gem-menu-item[role="menuitem"], [role="menuitem"]')].filter(it => {
          if (!visible(it) || it.disabled || it.getAttribute('aria-disabled') === 'true') return false;
          const labels = [it.getAttribute('value'), it.getAttribute('aria-label'), it.getAttribute('leadingicon'),
            it.querySelector('mat-icon[fonticon]')?.getAttribute('fonticon'), text(it)];
          return !excluded.test(labels.join(' '));
        });
        const label = image
          ? /^(?:download(?:\s+(?:full[- ]size(?:\s+image)?|original(?:\s+image)?|image))?|下载(?:原图|图片|完整尺寸(?:图片)?)?|下載(?:原圖|圖片)?)$/i
          : /^(?:download|下载|下載)(?:\b|$)/i;
        const download = items.find(it => it.getAttribute('value') === 'download') || items.find(it =>
          it.querySelector('mat-icon[fonticon="download"]') || (!image && it.getAttribute('leadingicon') === 'download') || label.test(text(it)));
        if (!download || Date.now() >= menuDeadline) return false;
        download.click();
        return true;
      }, { id: menuId || entry.menuId, image, menuDeadline }), Math.max(1, menuDeadline - Date.now())).catch(e => {
        if (e.code !== 'SNAPSHOT_TIMEOUT') throw e;
        return false;
      });
      if (clicked) return;
      await sleep(Math.min(50, Math.max(0, menuDeadline - Date.now())));
    }
    fail('NO_DOWNLOAD_CONTROL', 'Menu download item not found');
  } finally {
    if (page.url() === url) await page.keyboard?.press('Escape').catch(() => {});
  }
}

// Track only the selected page and descendants established by CDP lineage.
// Detached frame IDs remain valid for this short-lived download window.
function trackPageFrames(pageSession) {
  const ownedFrames = new Set();
  const trace = [];
  const note = (event, frameId, parentFrameId) => trace.push({ event, frameId: frameId || null, parentFrameId: parentFrameId || null });
  const add = (event, id, parent, allowed) => {
    if (allowed && id) { ownedFrames.add(id); note(event, id, parent); }
    else note(event + '.rejected', id, parent);
  };
  const attached = e => add('Page.frameAttached', e.frameId, e.parentFrameId, ownedFrames.has(e.parentFrameId));
  const navigated = e => {
    const f = e.frame;
    add('Page.frameNavigated', f?.id, f?.parentId, !!f && (!f.parentId || ownedFrames.has(f.parentId)));
  };
  const detached = e => note('Page.frameDetached', e.frameId);
  pageSession.on('Page.frameAttached', attached);
  pageSession.on('Page.frameNavigated', navigated);
  pageSession.on('Page.frameDetached', detached);
  return {
    ownedFrames,
    trace,
    note,
    async start() {
      await pageSession.send('Page.enable');
      const tree = (await pageSession.send('Page.getFrameTree')).frameTree;
      function collect(node, parent) {
        if (!node?.frame?.id) fail('MEDIA_ERROR', 'Missing frame tree ID');
        add('Page.getFrameTree', node.frame.id, parent, true);
        for (const child of node.childFrames || []) collect(child, node.frame.id);
      }
      collect(tree, null);
    },
    stop() {
      pageSession.off('Page.frameAttached', attached);
      pageSession.off('Page.frameNavigated', navigated);
      pageSession.off('Page.frameDetached', detached);
    },
  };
}

class DownloadWindow {
  constructor(session, { ownedFrames, frameNote, targetId, stage, limit, stall, deadline, record }) {
    Object.assign(this, { session, ownedFrames, frameNote, targetId, stage, limit, stall, deadline, record });
    this.owned = new Set();
    this.foreign = new Set();
    this.progress = new Map();
    this.active = null;
    this.pending = new Set();
    this.foreignLog = [];
    this.transientPopups = new Map();
    const isAllowedDownloadUrl = u =>
      !u || u === 'about:blank' ||
      /^https:\/\/(?:contribution\.usercontent\.google\.com|lh\d+\.googleusercontent\.com|storage\.googleapis\.com|generativelanguage\.googleapis\.com)\//.test(u);
    this.begin = e => {
      if (!UUID.test(e.guid)) return;
      const a = this.active;
      let belongs = this.ownedFrames.has(e.frameId);
      let fromTransient = false;
      if (!belongs && a && !a.guid && this.transientPopups.has(e.frameId)) {
        this.ownedFrames.add(e.frameId);
        this.transientPopups.get(e.frameId).claimedDownload = true;
        belongs = true;
        fromTransient = true;
      }
      this.frameNote?.(
        fromTransient ? 'Browser.downloadWillBegin.ownedTransientPage'
          : belongs ? 'Browser.downloadWillBegin.ownedFrame'
            : 'Browser.downloadWillBegin.foreignFrame',
        e.frameId
      );
      if (a && belongs && !a.guid && Date.now() <= this.deadline && !this.owned.has(e.guid)) {
        a.guid = e.guid;
        a.begin = e;
        a.last = Date.now();
        this.owned.add(e.guid);
        this.pending.add(e.guid);
      } else {
        if (a && belongs) a.ambiguous = true;
        this.foreign.add(e.guid);
        this.foreignLog.push({
          guid: e.guid,
          frameId: e.frameId,
          suggestedFilename: e.suggestedFilename,
          quarantinePath: path.join(this.stage, e.guid),
        });
      }
      // Persist ownership before any cleanup. A failure is a fail-closed unknown file.
      this.persist = this.persist.then(() => this.record([...this.owned], [...this.foreign])).catch(errWrite => { this.recordError = errWrite; });
    };
    this.prog = e => {
      if (!this.owned.has(e.guid)) return;
      const a = this.active;
      const previous = this.progress.get(e.guid);
      this.progress.set(e.guid, e);
      if (a?.guid === e.guid) {
        if (!previous || e.receivedBytes > previous.receivedBytes) a.last = Date.now();
        if (Math.max(e.totalBytes || 0, e.receivedBytes || 0) > this.limit) {
          a.over = true;
          this.cancel(e.guid);
        }
      }
      if (e.state === 'completed' || e.state === 'canceled') this.pending.delete(e.guid);
    };
    this.target = e => {
      const t = e.targetInfo;
      if (t?.type === 'iframe') {
        const parentFrame = t.parentFrameId || t.openerFrameId || null;
        const belongs = !!t.targetId && !!parentFrame && this.ownedFrames.has(parentFrame);
        if (belongs) this.ownedFrames.add(t.targetId);
        this.frameNote?.(belongs ? 'Target.targetCreated.iframe' : 'Target.targetCreated.iframe.rejected', t.targetId, parentFrame);
      }
      if (this.active && t?.type === 'page') {
        const sameOpener = t.openerId === this.targetId && (!t.openerFrameId || this.ownedFrames.has(t.openerFrameId));
        if (sameOpener && !this.active.guid && isAllowedDownloadUrl(t.url || '')) {
          this.transientPopups.set(t.targetId, { openedAt: Date.now(), destroyed: false, claimedDownload: false, url: t.url || '' });
          this.frameNote?.('Target.targetCreated.transientDownloadPage', t.targetId, t.openerFrameId || t.openerId);
        } else if (t.openerId === this.targetId || !t.openerId) {
          this.active.popup = true;
        }
      }
    };
    this.targetChanged = e => {
      const t = e.targetInfo;
      if (this.active && t?.type === 'page' && this.transientPopups.has(t.targetId)) {
        const rec = this.transientPopups.get(t.targetId);
        rec.url = t.url || '';
        if (!isAllowedDownloadUrl(rec.url)) this.active.popup = true;
      }
    };
    this.targetDestroyed = e => {
      const rec = this.transientPopups.get(e.targetId);
      if (rec) {
        rec.destroyed = true;
        this.frameNote?.('Target.targetDestroyed.transientDownloadPage', e.targetId);
      }
    };
    this.persist = Promise.resolve();
    this.canceling = new Map();
    this.cancelRequests = [];
  }
  async start() {
    this.session.on('Browser.downloadWillBegin', this.begin);
    this.session.on('Browser.downloadProgress', this.prog);
    this.session.on('Target.targetCreated', this.target);
    this.session.on('Target.targetInfoChanged', this.targetChanged);
    this.session.on('Target.targetDestroyed', this.targetDestroyed);
    await this.session.send('Target.setDiscoverTargets', { discover: true });
    await this.session.send('Browser.setDownloadBehavior', { behavior: 'default' });
    await this.session.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: this.stage, eventsEnabled: true });
  }
  cancel(guid) {
    if (!this.owned.has(guid)) return Promise.resolve();
    if (!this.canceling.has(guid)) {
      this.cancelRequests.push(guid);
      this.canceling.set(guid, this.session.send('Browser.cancelDownload', { guid }).catch(e => { this.cancelError = String(e.message); }));
    }
    return this.canceling.get(guid);
  }
  async take(click) {
    const a = { guid: null, last: Date.now(), popup: false, over: false, ambiguous: false };
    this.active = a;
    this.transientPopups.clear();
    const checkPopups = (finalizing = false) => {
      const now = Date.now();
      for (const rec of this.transientPopups.values()) {
        if (!rec.claimedDownload && !rec.destroyed && now - rec.openedAt >= 1800) a.popup = true;
        if (finalizing && !rec.destroyed) a.popup = true;
      }
    };
    try {
      await click();
      while (Date.now() < this.deadline) {
        checkPopups(false);
        if (this.recordError) fail('STATE_WRITE_FAILED');
        if (a.popup) fail('OPENED_NEW_TAB');
        if (a.ambiguous) fail('DOWNLOAD_CONFLICT', 'Multiple same-frame GUIDs');
        if (a.over) { await this.cancel(a.guid); fail('FILE_TOO_LARGE'); }
        const p = a.guid && this.progress.get(a.guid);
        if (p?.state === 'canceled') fail('DOWNLOAD_CANCELED');
        if (p?.state === 'completed') {
          // Let already-queued competing begin/target events settle before claiming.
          await sleep(120);
          await this.persist;
          checkPopups(true);
          if (a.popup) fail('OPENED_NEW_TAB');
          if (a.ambiguous) fail('DOWNLOAD_CONFLICT');
          if (a.over) fail('FILE_TOO_LARGE');
          if (this.recordError) fail('STATE_WRITE_FAILED');
          const f = path.join(this.stage, a.guid);
          const stat = await fs.lstat(f);
          if (!stat.isFile() || stat.isSymbolicLink()) fail('INVALID_FILE_CONTENT');
          if (stat.size > this.limit) { await this.cancel(a.guid); fail('FILE_TOO_LARGE'); }
          return { guid: a.guid, filename: a.begin.suggestedFilename, path: f, bytes: stat.size };
        }
        if (a.guid && Date.now() - a.last >= this.stall) { await this.cancel(a.guid); fail('DOWNLOAD_STALLED'); }
        await sleep(30);
      }
      fail(a.guid ? 'DOWNLOAD_TIMEOUT' : 'NO_DOWNLOAD_STARTED');
    } finally {
      this.active = null;
    }
  }
  async finish() {
    for (const guid of this.pending) await this.cancel(guid);
    await this.persist;
    // Restore always, even if cancel RPC lost the race with completed event.
    await this.session.send('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: false });
    this.session.off('Browser.downloadWillBegin', this.begin);
    this.session.off('Browser.downloadProgress', this.prog);
    this.session.off('Target.targetCreated', this.target);
    this.session.off('Target.targetInfoChanged', this.targetChanged);
    this.session.off('Target.targetDestroyed', this.targetDestroyed);
  }
}

function cleanName(raw) {
  let n = String(raw || '').normalize('NFC');
  if (!n || /[\x00-\x1f\x7f\/\\]|\.{2}|^\s*\.|[<>:"|?*]/.test(n)) fail('INVALID_FILE_CONTENT', 'Unsafe suggested filename');
  n = n.trim();
  if (!n || Buffer.byteLength(n) > 180) fail('INVALID_FILE_CONTENT', 'Invalid filename length');
  return n;
}

function imageType(b) {
  if (b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (b[0] === 255 && b[1] === 216 && b[2] === 255) return 'jpeg';
  if (b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP') return 'webp';
  if (/^GIF8[79]a/.test(b.subarray(0, 6).toString())) return 'gif';
  if (b.subarray(4, 8).toString() === 'ftyp' && /avif|avis/.test(b.subarray(8, 32).toString())) return 'avif';
  return null;
}

function imageInfo(f) {
  const s = run('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', '-g', 'orientation', f]);
  const width = Number(s.match(/pixelWidth:\s*(\d+)/)?.[1]);
  const height = Number(s.match(/pixelHeight:\s*(\d+)/)?.[1]);
  const orientation = Number(s.match(/orientation:\s*(\d+)/)?.[1] || 1);
  if (!width || !height || orientation < 1 || orientation > 8) fail('INVALID_FILE_CONTENT', 'sips invalid dimensions');
  return { width: orientation >= 5 ? height : width, height: orientation >= 5 ? width : height, orientation };
}

function parseIsoBoxes(buf, start, end) {
  const boxes = [];
  let off = start;
  while (off + 8 <= end) {
    let size = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('latin1');
    let hdr = 8;
    if (size === 1) {
      if (off + 16 > end) return null;
      size = Number(buf.readBigUInt64BE(off + 8));
      hdr = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (!Number.isSafeInteger(size) || size < hdr || off + size > end) return null;
    boxes.push({ type, start: off, hdr, size, end: off + size });
    off += size;
  }
  return off === end ? boxes : null;
}

function videoInfo(b, ext) {
  if (b.length < 256) fail('INVALID_FILE_CONTENT', 'Video file too small');
  if (ext === '.mp4' || ext === '.mov') {
    const top = parseIsoBoxes(b, 0, b.length);
    if (!top) fail('INVALID_FILE_CONTENT', 'Truncated or invalid ISO BMFF container');
    const ftyp = top.find(x => x.type === 'ftyp');
    if (!ftyp) fail('INVALID_FILE_CONTENT', 'Missing ftyp box');
    const brands = b.subarray(ftyp.start + ftyp.hdr, Math.min(ftyp.end, ftyp.start + ftyp.hdr + 64)).toString('latin1');
    if (/avif|avis/.test(brands)) fail('INVALID_FILE_CONTENT', 'AVIF image is not a video');
    const moov = top.find(x => x.type === 'moov');
    const mdat = top.find(x => x.type === 'mdat');
    if (!moov || !mdat) fail('INVALID_FILE_CONTENT', 'Missing moov or mdat box');
    const sub = parseIsoBoxes(b, moov.start + moov.hdr, moov.end);
    if (!sub) fail('INVALID_FILE_CONTENT', 'Corrupt moov container');
    const mvhd = sub.find(x => x.type === 'mvhd');
    const trak = sub.find(x => x.type === 'trak');
    if (!mvhd || !trak) fail('INVALID_FILE_CONTENT', 'Missing mvhd or trak box');
    const ver = b[mvhd.start + mvhd.hdr];
    const timescale = ver === 1 ? b.readUInt32BE(mvhd.start + mvhd.hdr + 20) : b.readUInt32BE(mvhd.start + mvhd.hdr + 12);
    const dur = ver === 1 ? Number(b.readBigUInt64BE(mvhd.start + mvhd.hdr + 24)) : b.readUInt32BE(mvhd.start + mvhd.hdr + 16);
    if (!timescale || !dur) fail('INVALID_FILE_CONTENT', 'Invalid video duration');
    return { durationSec: Number((dur / timescale).toFixed(2)), container: ext.slice(1) };
  }
  if (ext === '.webm') {
    if (!(b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3)) fail('INVALID_FILE_CONTENT', 'Invalid EBML magic');
    if (!b.subarray(0, 64).toString('latin1').includes('webm')) fail('INVALID_FILE_CONTENT', 'Missing webm doctype');
    if (b.indexOf(Buffer.from([0x18, 0x53, 0x80, 0x67])) < 0) fail('INVALID_FILE_CONTENT', 'Missing WebM Segment');
    return { durationSec: null, container: 'webm' };
  }
  fail('INVALID_FILE_CONTENT', 'Video extension not allowlisted');
}

async function validate(download, kind, natural, stage) {
  const name = cleanName(download.filename);
  const ext = path.extname(name).toLowerCase();
  const b = await fs.readFile(download.path);
  const result = { ...download, name, sha256: createHash('sha256').update(b).digest('hex'), display: null };
  try {
    if (kind === 'image') {
      const type = imageType(b);
      if (!type || !({ png: ['.png'], jpeg: ['.jpg', '.jpeg'], webp: ['.webp'], gif: ['.gif'], avif: ['.avif'] }[type].includes(ext))) {
        fail('INVALID_FILE_CONTENT', 'Image signature/extension mismatch');
      }
      const actual = imageInfo(download.path);
      result.width = actual.width;
      result.height = actual.height;
      result.natural = natural;
      if (!natural?.width || !natural?.height) fail('INVALID_FILE_CONTENT', 'No trustworthy natural dimensions');
      if (actual.width < natural.width || actual.height < natural.height) fail('RESOLUTION_BELOW_NATURAL');
      // Conversion is a true decode; separate original and presentation copy.
      const display = path.join(stage, download.guid + '.display.jpg');
      try {
        for (const [size, quality] of [[2048, 85], [1600, 75], [1280, 65], [960, 55], [640, 45]]) {
          run('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', String(quality), '-Z', String(size), download.path, '--out', display]);
          const d = imageInfo(display);
          const stat = await fs.stat(display);
          if (actual.orientation === 1 && d.orientation === 1 && stat.size > 0 && stat.size <= 4000000) {
            result.display = display;
            result.displayBytes = stat.size;
            break;
          }
        }
      } catch (e) {
        fail('INVALID_FILE_CONTENT', 'sips failed to decode image: ' + e.message.slice(0, 160));
      }
      if (!result.display) await fs.rm(display, { force: true });
    } else if (kind === 'video') {
      const info = videoInfo(b, ext);
      result.durationSec = info.durationSec;
      result.container = info.container;
    } else if (ext === '.pdf') {
      const tail = b.subarray(-2048).toString('latin1');
      const xref = Number(tail.match(/startxref\s+(\d+)\s+%%EOF\s*$/)?.[1]);
      if (!b.subarray(0, 5).equals(Buffer.from('%PDF-')) || !Number.isSafeInteger(xref) || xref < 5 || xref >= b.length || !(/^(?:xref\b|\d+\s+\d+\s+obj\b)/.test(b.subarray(xref, xref + 48).toString('latin1')))) {
        fail('INVALID_FILE_CONTENT', 'PDF header/trailer/xref invalid');
      }
      run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', 'ObjC.import("PDFKit"); function run(a){let d=$.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(a[0]));if(!d||d.isNil()||Number(d.pageCount)<1)throw Error("bad PDF");return String(d.pageCount);}', download.path]);
    } else if (['.zip', '.docx', '.xlsx', '.pptx'].includes(ext)) {
      if (b[0] !== 80 || b[1] !== 75 || !['0304', '0506'].includes(b.subarray(2, 4).toString('hex'))) fail('INVALID_FILE_CONTENT', 'ZIP magic');
      const list = run('/usr/bin/unzip', ['-Z1', download.path]).trim().split('\n');
      if (list.some(n => /^\//.test(n) || n.split('/').includes('..') || n.includes('\\'))) fail('INVALID_FILE_CONTENT', 'Unsafe ZIP entry');
      run('/usr/bin/unzip', ['-t', download.path]);
      const required = { '.docx': 'word/document.xml', '.xlsx': 'xl/workbook.xml', '.pptx': 'ppt/presentation.xml' }[ext];
      if (required && ![required, '[Content_Types].xml', '_rels/.rels'].every(n => list.includes(n))) fail('INVALID_FILE_CONTENT', 'OOXML manifest missing');
    } else if (['.csv', '.txt', '.md', '.json'].includes(ext)) {
      const t = new TextDecoder('utf-8', { fatal: true }).decode(b);
      if (t.includes('\0')) fail('INVALID_FILE_CONTENT', 'NUL in text');
      if (ext === '.json') JSON.parse(t);
    } else {
      fail('INVALID_FILE_CONTENT', 'File extension not allowlisted');
    }
  } catch (e) {
    if (['INVALID_FILE_CONTENT', 'RESOLUTION_BELOW_NATURAL'].includes(e.code)) throw e;
    fail('INVALID_FILE_CONTENT', String(e.message).slice(0, 200));
  }
  return result;
}

async function cleanupStage(stage, owned, foreign, warnings) {
  for (const guid of owned) {
    if (UUID.test(guid) && !foreign.includes(guid)) {
      for (const suffix of ['', '.crdownload', '.display.jpg']) {
        await fs.rm(path.join(stage, guid + suffix), { force: true });
      }
    }
  }
  const names = (await fs.readdir(stage)).filter(n => n !== 'manifest.json');
  if (names.length) {
    warnings.push({ code: 'QUARANTINE_RETAINED', path: stage, files: names });
    return;
  }
  await fs.rm(path.join(stage, 'manifest.json'), { force: true });
  await fs.rmdir(stage);
}

async function archive(v, out, url, kind) {
  await safeDir(out);
  async function put(src, name) {
    const ext = path.extname(name);
    const stem = name.slice(0, name.length - ext.length);
    const temp = path.join(out, '.media-' + randomUUID() + '.tmp');
    try {
      await fs.copyFile(src, temp, fs.constants.COPYFILE_EXCL);
      await fs.chmod(temp, 0o600);
      for (let i = 0; i < 20; i++) {
        const dest = path.join(out, i ? stem + '-' + randomUUID().slice(0, 8) + ext : name);
        try { await fs.link(temp, dest); return dest; }
        catch (e) { if (e.code !== 'EEXIST') throw e; }
      }
      fail('ARCHIVE_FAILED', 'Could not allocate unique filename');
    } finally {
      await fs.rm(temp, { force: true });
    }
  }
  const originalPath = await put(v.path, v.name);
  let displayPath = null;
  if (v.display) {
    try { displayPath = await put(v.display, path.basename(originalPath, path.extname(originalPath)) + '-display.jpg'); }
    catch { /* original remains available */ }
  }
  const link = p => p.replace(/%/g, '%25').replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/#/g, '%23').replace(/\[/g, '%5B').replace(/\]/g, '%5D');
  const mb = (v.bytes / (1024 * 1024)).toFixed(2);
  let videoNote = null;
  if (kind === 'video') {
    const dur = v.durationSec ? `时长 ${v.durationSec}s，` : '';
    const tier = v.bytes <= 50 * 1024 * 1024 ? '手机/电脑均可直接打开播放' : '体积超过 50 MB，手机远程读取较慢，建议电脑打开';
    videoNote = `视频文件（${dur}${mb} MB；${tier}）`;
  }
  const markdown = [displayPath ? '![图片](' + link(displayPath) + ')' : null, videoNote, '[原件](' + link(originalPath) + ')', '[原网页对话](' + url + ')'].filter(Boolean).join('\n\n');
  return {
    bytes: v.bytes,
    sha256: v.sha256,
    originalPath,
    displayPath,
    displayBytes: displayPath ? v.displayBytes : null,
    width: v.width,
    height: v.height,
    natural: v.natural,
    durationSec: v.durationSec ?? null,
    conversationUrl: url,
    display_markdown: markdown,
  };
}

async function execute(o, deps = {}) {
  const result = { ok: false, code: null, conversationUrl: null, restoredDefault: null, items: [], warnings: [], foreignDownloads: [] };
  const checking = o.command === 'check' || o.command === 'submit-draft';
  if (checking) Object.assign(result, { reloaded: false, skippedReloadReason: null, safeToResend: false });
  const connect = deps.connect || defaultConnect;
  const hold = deps.hold || holdStatus;
  let lock, browser, session, pageSession, stage, dlWindow, frameTracker, root, manifest, dirtyStarted = false;
  const validated = [];
  let error = null;
  try {
    lock = await lease(o);
    await requireIdle(hold, o.hold);
    if (o.command === 'reset') {
      if (await exists(lock.dirty)) {
        let mark;
        try { mark = await readJSON(lock.dirty); }
        catch { fail('DIRTY_STATE_REQUIRES_RESET', 'Invalid dirty marker; preserve for manual review'); }
        if (mark.cdp !== o.cdp) fail('DIRTY_STATE_REQUIRES_RESET', 'Reset endpoint differs from dirty marker');
      }
      browser = await connect(o.cdp);
      session = await browser.newBrowserCDPSession();
      await session.send('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: false });
      result.restoredDefault = true;
      const base = path.join(o.state, 'staging');
      if (await exists(base)) {
        await safeDir(base);
        for (const name of await fs.readdir(base)) {
          const dir = path.join(base, name);
          const st = await fs.lstat(dir);
          if (!UUID.test(name) || !st.isDirectory() || st.isSymbolicLink()) {
            result.warnings.push({ code: 'UNKNOWN_STAGING_RETAINED', path: dir });
            continue;
          }
          let m;
          try { m = await readJSON(path.join(dir, 'manifest.json')); }
          catch { result.warnings.push({ code: 'UNKNOWN_STAGING_RETAINED', path: dir }); continue; }
          if (m.id !== name || m.cdp !== o.cdp || !Array.isArray(m.owned) || !Array.isArray(m.foreign) || live(m.pid)) {
            result.warnings.push({ code: 'UNKNOWN_STAGING_RETAINED', path: dir });
            continue;
          }
          await cleanupStage(dir, m.owned, m.foreign, result.warnings);
        }
      }
      await fs.rm(lock.dirty, { force: true });
      if (await exists(path.join(o.state, 'gemini-attempts.json'))) {
        await editAttempts(o, data => {
          data.attempts = data.attempts.filter(a => {
            if (a.cdp !== o.cdp || !unusedResend(a)) return true;
            if (data.active[o.cdp] === a.attemptId) delete data.active[o.cdp];
            return false;
          });
        });
      }
      result.ok = true;
      result.code = 'RESET_OK';
    } else if (checking) {
      browser = await connect(o.cdp);
      const { page } = await selectPage(browser, o, result, true);
      const warmup = o.reloadIfIdle !== null && !o.expectedPrompt && !o.conversation && !o.reload;
      const attempt = warmup ? null : await selectAttempt(o, page.url());
      if (o.command === 'submit-draft') {
        await submitDraft(page, o, result, attempt, deps);
      } else {
        const lastUsedPath = path.join(o.state, 'last-used.json');
        const last = await readJSON(lastUsedPath).catch(() => null);
        result.idleSeconds = Number.isFinite(last?.ts) ? Math.max(0, Math.floor((Date.now() - last.ts) / 1000)) : null;
        const idleReload = o.reloadIfIdle !== null && (result.idleSeconds === null || result.idleSeconds >= o.reloadIfIdle);
        const checked = await checkPage(page, { ...o, idleReload }, result, {
          attempt, read: p => snapshot(p, { legacyAnchor: needsLegacyAnchor(attempt) }),
          save: (a, patch) => updateAttempt(o, a, patch),
          beforeNavigate: () => requireIdle(hold, o.hold),
          wait: deps.sleep || sleep, now: deps.now || Date.now,
          hydrateMs: deps.hydrateMs, stableMs: deps.stableMs, pollMs: deps.pollIntervalMs,
          inspect: async (p, s, index) => {
            const handle = await p.evaluateHandle(readGeminiDOM, { ...OBSERVATION, replyFor: { historyKey: s.historyKey, index } });
            try {
              const element = handle.asElement();
              if (!element) return { controls: [], images: [] };
              const { rows } = await discover(element, { kind: 'file' }, false);
              return { controls: rows.controls, images: rows.images };
            } finally { await handle.dispose().catch(() => {}); }
          },
        });
        Object.assign(result, checked);
        if (result.ok) await atomicJSON(lastUsedPath, { ts: Date.now(), url: result.conversationUrl }).catch(() => {});
      }
    } else {
      browser = await connect(o.cdp);
      const { context, page } = await selectPage(browser, o, result);
      if (!o.inspect) await ensureGeminiTabVisible(page);
      const deadline = Date.now() + o.timeout;
      root = await scope(page, o, deadline);
      const found = await discover(root, o, !o.inspect);
      result.inspect = { controls: found.rows.controls, images: found.rows.images };
      if (o.inspect) {
        result.ok = true;
        result.code = 'INSPECT_OK';
        return result;
      }
      if (!found.rows.selected.length) fail('NO_DOWNLOAD_CONTROL');
      if (page.url() !== result.conversationUrl) fail('CONVERSATION_MISMATCH');
      await hold(o.hold);
      await safeDir(o.out);
      const base = await safeDir(path.join(o.state, 'staging'));
      stage = path.join(base, lock.id);
      await safeDir(stage);
      manifest = { id: lock.id, pid: process.pid, cdp: o.cdp, owned: [], foreign: [] };
      const record = async (owned, foreign) => {
        manifest = { ...manifest, owned, foreign };
        await atomicJSON(path.join(stage, 'manifest.json'), manifest);
      };
      await record([], []);
      pageSession = await context.newCDPSession(page);
      frameTracker = trackPageFrames(pageSession);
      await frameTracker.start();
      const targetId = (await pageSession.send('Target.getTargetInfo')).targetInfo.targetId;
      session = await browser.newBrowserCDPSession();
      await atomicJSON(lock.dirty, { pid: process.pid, id: lock.id, cdp: o.cdp, stage });
      dirtyStarted = true;
      dlWindow = new DownloadWindow(session, {
        ownedFrames: frameTracker.ownedFrames,
        frameNote: frameTracker.note,
        targetId,
        stage,
        limit: o.max,
        stall: o.stall,
        deadline,
        record,
      });
      await dlWindow.start();
      for (const entry of found.rows.selected) {
        await hold(o.hold);
        if (page.url() !== result.conversationUrl) fail('CONVERSATION_MISMATCH');
        const handle = found.handles[entry.index];
        if (!handle) fail('NO_DOWNLOAD_CONTROL');
        const d = await dlWindow.take(async () => {
          if (entry.action === 'export-menu-download' || entry.action === 'image-menu-download') {
            await clickMenuDownload(page, root, handle, entry, deadline);
          } else {
            await handle.evaluate((el, r) => {
              if (!el.isConnected || !r.isConnected || !r.contains(el) || el.disabled) throw Error('Stale download control');
              el.click();
            }, root);
          }
        });
        if (page.url() !== result.conversationUrl) fail('CONVERSATION_MISMATCH', 'Page changed during official download');
        validated.push(await validate(d, o.kind, entry.natural, stage));
      }
    }
  } catch (e) {
    error = e;
  } finally {
    if (dirtyStarted) {
      try {
        await dlWindow.finish();
        result.restoredDefault = true;
        await fs.rm(lock.dirty, { force: true });
      } catch (e) {
        result.restoredDefault = false;
        error = err('DIRTY_STATE_REQUIRES_RESET', 'Failed to restore default: ' + String(e.message).slice(0, 160));
      }
      result.foreignDownloads = dlWindow?.foreignLog || [];
      result.cancelRequests = dlWindow?.cancelRequests || [];
      if (dlWindow?.cancelError) result.warnings.push({ code: 'CANCEL_RACE_OR_ERROR', message: dlWindow.cancelError });
      if (result.foreignDownloads.length) result.warnings.push({ code: 'FOREIGN_DOWNLOAD_ISOLATED', count: result.foreignDownloads.length });
    }
    if (root) await root.dispose().catch(() => {});
    if (frameTracker) {
      frameTracker.stop();
      result.frameTrace = frameTracker.trace;
    }
    if (pageSession) await pageSession.detach().catch(() => {});
    if (session) await session.detach().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    if (!error && o.command === 'fetch' && !o.inspect) {
      try {
        for (const v of validated) result.items.push(await archive(v, o.out, result.conversationUrl, o.kind));
        await atomicJSON(path.join(o.state, 'last-used.json'), { ts: Date.now(), url: result.conversationUrl }).catch(() => {});
        result.ok = true;
        result.code = 'FETCH_OK';
      } catch (e) {
        error = e;
      }
    }
    if (stage && manifest) {
      try {
        if (result.restoredDefault !== false) await cleanupStage(stage, manifest.owned, manifest.foreign, result.warnings);
      } catch (e) {
        result.warnings.push({ code: 'STAGING_CLEANUP_FAILED', message: String(e.message) });
      }
    }
    if (lock) await lock.release().catch(e => { result.warnings.push({ code: 'LOCK_CLEANUP_FAILED', message: String(e.message) }); });
  }
  if (error) {
    result.ok = false;
    result.code = error.code && /^[A-Z][A-Z_]+$/.test(error.code) ? error.code : 'MEDIA_ERROR';
    result.message = String(error.message).slice(0, 400);
    if (checking) {
      const gate = ['SORRY_GATE', 'CAPTCHA_GATE', 'LOGIN_REQUIRED'].includes(result.code);
      Object.assign(result, { state: gate ? 'GATE' : 'UNCERTAIN', reason: result.code, safeToResend: false });
      if (['HOLD_BUSY', 'MEDIA_BUSY'].includes(result.code)) result.skippedReloadReason = 'hold_busy';
    }
  }
  if (result.items.length === 1) Object.assign(result, result.items[0]);
  else if (result.items.length > 1) result.display_markdown = result.items.map(i => i.display_markdown).join('\n\n');
  return result;
}

async function main(argv) {
  let o;
  try {
    o = options(argv);
  } catch (e) {
    console.log(JSON.stringify({ ok: false, code: 'PARAMETER_ERROR', message: e.message, conversationUrl: null, restoredDefault: null }));
    return 2;
  }
  let result;
  try {
    result = await execute(o);
  } catch (e) {
    result = { ok: false, code: 'MEDIA_ERROR', message: String(e.message).slice(0, 400), conversationUrl: null, restoredDefault: null };
  }
  console.log(JSON.stringify(result));
  return result.ok ? 0 : 3;
}

export {
  options, execute, DownloadWindow, trackPageFrames, validate, holdStatus, cleanupStage, SELECTORS, getConfig, loadChromium, main,
  guardGeminiAsk, recordGeminiBaseline, claimGeminiSubmission, geminiDraftPresent, uploadGeminiAttachments,
  verifyGeminiPreSend, sendGeminiAttachmentPrompt,
};
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
