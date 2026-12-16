import { createHash } from 'node:crypto';

const APP = 'https://gemini.google.com/app';
const MAX_RELOADS = 4;
const STAGNANT_FOR_RELOAD = 2;
const NO_MEDIA = Object.freeze({ image: false, file: false, video: false });
const RESERVED = /^(?:download|settings|extensions|gems|faq|updates|saved-info|scheduled|search)$/i;
const hash = text => createHash('sha256').update(text).digest('hex');
const space = text => String(text ?? '').trim().replace(/\s+/gu, ' ');
const fold = text => space(text).normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu, '');
const promptHash = text => hash(space(text).normalize('NFKC'));

function matchesPrompt(prompt, texts, allowPrefix = false) {
  const exact = space(prompt);
  const loose = fold(prompt);
  return !!exact && texts.some(text => {
    const candidate = space(text);
    if (candidate === exact || (allowPrefix && candidate.startsWith(exact))) return true;
    const fallback = fold(text);
    return !!loose && (loose === fallback || (allowPrefix && fallback.startsWith(loose)));
  });
}

function conversationId(url) {
  try {
    const { origin, pathname } = new URL(url);
    const id = pathname.match(/^\/app\/([a-z\d_-]{8,})\/?$/i)?.[1];
    if (origin === 'https://gemini.google.com' && id && !RESERVED.test(id)) return id;
  } catch { /* An absent or malformed URL supplies no identity. */ }
  return null;
}

function bareApp(url) {
  return /^https:\/\/gemini\.google\.com\/app\/?(?:[?#]|$)/.test(url);
}

function urlGate(url) {
  const match = /^https:\/\/([^/:?#]+)(\/[^?#]*)?/i.exec(url);
  const host = match?.[1]?.toLowerCase();
  if (host === 'accounts.google.com') return 'LOGIN_REQUIRED';
  if (host?.endsWith('.google.com') && /^\/sorry(?:\/|$)/i.test(match[2] || '')) return 'SORRY_GATE';
  return null;
}

// Serialized by Playwright. Reading history must work for nodes outside the
// viewport, where content-visibility can make innerText empty.
function readGeminiDOM(s) {
  const visible = e => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden' && getComputedStyle(e).display !== 'none';
  const all = selector => [...document.querySelectorAll(selector)];
  const text = e => [...new Set([e.innerText, e.textContent].map(t => String(t ?? '').trim()).filter(Boolean))];
  const roots = (selector, excluded) => all(selector).filter(e => !e.parentElement?.closest(selector) && !e.closest(excluded));
  const editors = all(s.editor).filter(visible);
  const editor = editors.find(e => e.closest(s.composer)) || editors[0];
  const drafts = editor ? [...new Set([String(editor.value ?? '').trim(), ...text(editor)].filter(Boolean))] : [];
  let composer = editor?.closest(s.composer);
  while (composer?.parentElement?.closest(s.composer)) composer = composer.parentElement.closest(s.composer);
  const inComposer = e => !!(composer ? composer.contains(e) : e.closest(s.composer)) &&
    !e.closest(s.assistant) && !e.closest(s.user);
  const previews = all(s.draftAttachment).filter(e => inComposer(e) && visible(e));
  // A preview component, its thumbnail, and its remove control describe one
  // attachment. Batch containers and native file inputs do not count as items.
  const batchContainers = '.uploader-file-preview-container, .attachment-preview-wrapper';
  const candidates = previews.filter(e => e.matches(s.attachmentItem) && !e.matches(batchContainers));
  const items = candidates.filter(e => !candidates.some(parent => parent !== e && parent.contains(e)));
  const thumbnailSelectors = [
    'file-preview-container img, [data-test-id*="attachment-preview"] img, [data-test-id*="file-preview"] img',
    '.uploader-file-preview-container img, .attachment-preview-wrapper img, .file-preview-container img, .new-file-preview-container img',
  ].join(', ');
  for (const image of all(thumbnailSelectors)) {
    if (inComposer(image) && visible(image) && !items.some(item => item.contains(image))) items.push(image);
  }
  const occurrences = new Map();
  const attachmentKeys = items.map(item => {
    const markers = [item, ...item.querySelectorAll('img, [title], [aria-label], [data-file-id], [data-attachment-id]')];
    const signature = [item.tagName, item.textContent?.trim(), markers.map(e => [
      e.getAttribute('data-file-id'), e.getAttribute('data-attachment-id'), e.getAttribute('title'),
      e.getAttribute('aria-label'), e.getAttribute('src'), e.getAttribute('alt'),
    ])];
    const key = JSON.stringify(signature);
    const occurrence = occurrences.get(key) || 0;
    occurrences.set(key, occurrence + 1);
    // Keep unique keys stable when an identical preview is added later.
    return occurrence ? JSON.stringify([...signature, occurrence]) : key;
  });
  const fileInputs = all('input[type="file"]').filter(e => inComposer(e) && e.files?.length);
  const hasDraftAttachment = items.length > 0 || fileInputs.length > 0 ||
    previews.some(e => !e.matches(batchContainers) || !!e.textContent?.trim());
  const pendingUpload = all(s.uploadProgress).some(e => inComposer(e) && visible(e));
  const captcha = all('iframe[src*="recaptcha"], iframe[title*="recaptcha" i], iframe[src*="hcaptcha"], #captcha-form').some(visible);
  const notice = all('[role="alert"], [role="dialog"], [aria-modal="true"]').filter(visible).map(e => e.innerText || '').join('\n');
  const noticeText = editor ? notice : (document.body?.innerText || '');
  const login = all('a, button').some(e => visible(e) && /^(sign in|log in|登录|登入|登錄)$/i.test((e.getAttribute('aria-label') || e.innerText || '').trim()));
  let gate = null;
  if (/(?:^|\/)sorry(?:\/|$)/i.test(location.pathname) || /unusual traffic|异常流量|異常流量/i.test(noticeText)) gate = 'SORRY_GATE';
  else if (captcha || /verify (?:that )?you are human|验证您是真人|验证你是真人|人机验证/i.test(noticeText)) gate = 'CAPTCHA_GATE';
  else if (login) gate = 'LOGIN_REQUIRED';

  const hiddenUserContent = '.cdk-visually-hidden, .screen-reader-user-query-label, [hidden]';
  const users = roots(s.user, hiddenUserContent);
  const models = s.baseline ? [] : roots(s.assistant, '[hidden], [aria-hidden="true"]').filter(e => !e.closest(s.user));
  const follows = (a, b) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
  const replyData = model => {
    if (!model) return null;
    const imagePreview = model.querySelector('generated-image, .generated-image, [data-media-kind="image"]');
    const images = [...model.querySelectorAll('img')].filter(e => !e.closest(s.fileRegion) && (e.naturalWidth >= 256 && e.naturalHeight >= 256 || imagePreview?.contains(e)));
    const videos = [...model.querySelectorAll('video')];
    return {
      replyText: (text(model)[0] || '').replace(/^\s*(?:Gemini said|Gemini 回复)[：:]?\s*/i, '').replace(/\n?\s*0:00\s*\/\s*0:00\s*$/, '').trim(),
      hasMedia: { image: !!imagePreview || images.length > 0, file: !!model.querySelector(s.fileRegion), video: !!model.querySelector(s.videoRegion) },
      mediaProgress: [images.map(e => [e.naturalWidth, e.naturalHeight]), videos.map(e => [e.readyState, e.videoWidth, e.videoHeight])],
    };
  };
  const boundReplies = [];
  // Short queries mark the visible text aria-hidden and use a separate reader label.
  const excludedUserContent = [
    hiddenUserContent,
    'button', '[role="button"]', 'mat-icon', 'svg', 'script', 'style',
    'attachment-card', 'uploaded-file', 'uploaded-file-preview', 'file-preview', '[data-attachment]',
    'user-query-file-preview', '.query-file-preview',
    '.attachment-card', '.attachment-chip', '.uploaded-file', '.file-preview', '.image-preview',
    '[data-test-id*="attachment" i]', '[data-test-id*="file-preview" i]',
  ].join(', ');
  const structuredText = root => {
    const parts = [];
    const separateBlock = () => {
      if (parts.length && !parts.at(-1).endsWith('\n')) parts.push('\n');
    };
    const visit = node => {
      if (node.nodeType === 3) {
        if (node.nodeValue) parts.push(node.nodeValue);
        return;
      }
      if (node.nodeType !== 1 || node.matches(excludedUserContent)) return;
      if (node.tagName === 'BR') {
        parts.push('\n');
        return;
      }
      const block = /^(?:DIV|P|LI|PRE|BLOCKQUOTE|H[1-6])$/.test(node.tagName);
      if (block) separateBlock();
      for (const child of node.childNodes) visit(child);
      if (block) separateBlock();
    };
    visit(root);
    return parts.join('').trim();
  };
  const oldUserText = e => text(e).flatMap(t => [t.replace(/^(?:You said|你说|你說)(?:[：:]|\s)*/i, '').trim(), t]);
  let modelIndex = 0;
  const turns = users.map((user, index) => {
    const next = users[index + 1];
    let model = null;
    while (modelIndex < models.length && (!next || follows(models[modelIndex], next))) {
      if (follows(user, models[modelIndex])) model = models[modelIndex];
      modelIndex++;
    }
    boundReplies.push(model);
    const query = user.querySelector('.query-text, [data-test-id="user-query-text"]');
    const body = query || user;
    const lines = [...body.querySelectorAll('.query-text-line')].filter(e =>
      !e.closest(excludedUserContent) && !e.parentElement?.closest('.query-text-line'));
    const userText = lines.length ? lines.map(structuredText).join('\n').trim() : structuredText(body);
    return {
      key: user.getAttribute('data-message-id') || user.getAttribute('data-turn-id') || null,
      texts: userText ? [userText] : [],
      // Preserve the old first candidate solely for matching a stored anchor.
      ...(s.legacyAnchor ? { legacyText: [...(query ? oldUserText(query) : []), ...oldUserText(user)].find(Boolean) } : {}),
      reply: replyData(model),
    };
  });

  const normal = [], pinned = [];
  for (const a of all('a[href*="/app/"], a[data-sidebar-conv]')) {
    const raw = a.getAttribute('href');
    if (!raw) continue;
    let url;
    try { url = new URL(raw, location.href); } catch { continue; }
    if (url.origin !== 'https://gemini.google.com' && !(location.protocol === 'file:' && a.hasAttribute('data-sidebar-conv'))) continue;
    const group = a.closest('[data-pinned="true"], .pinned, [aria-label*="Pinned" i], [aria-label*="已固定"], [aria-label*="置顶"]') ? pinned : normal;
    group.push(url.href);
  }
  const links = [...new Set([...normal, ...pinned])];
  const generating = all(s.generating).some(visible);
  const url = location.href;
  const historyKey = JSON.stringify([url, turns.map(t => [t.key, t.texts])]);
  if (s.replyFor) {
    if (gate || s.replyFor.historyKey !== historyKey) return null;
    return s.replyFor.index === -1 ? models.at(-1) || null : boundReplies[s.replyFor.index] || null;
  }
  const draftProof = JSON.stringify([historyKey, drafts, links, hasDraftAttachment, pendingUpload,
    attachmentKeys, fileInputs.map(e => e.files.length)]);
  let sendReady = false;
  if ((s.checkSend || s.submitProof !== undefined) && composer && !gate && !generating && !pendingUpload &&
      !all('[role="dialog"], [aria-modal="true"]').some(visible)) {
    const buttons = all(s.sendButton).filter(e => inComposer(e) && visible(e) &&
      !e.disabled && !e.closest('[aria-disabled="true"], fieldset[disabled]'));
    const button = buttons.length === 1 ? buttons[0] : null;
    if (button) {
      const rect = button.getBoundingClientRect();
      sendReady = rect.width > 0 && rect.height > 0 &&
        button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
      if (sendReady && s.submitProof === draftProof) {
        button.click();
        return true;
      }
    }
  }
  if (s.submitProof !== undefined) return false;
  const historyDisabled = all(s.historyDisabled).some(visible) || /(?:activity is turned off|history is off|对话记录已关闭|聊天记录已关闭)/i.test(notice);
  return {
    url, gate, generating, editorReady: !!editor && document.readyState !== 'loading', drafts, hasDraftAttachment,
    pendingUpload, attachmentKeys, turns, modelTurns: models.length, orphanReply: users.length ? null : replyData(models.at(-1)),
    links, historyDisabled, emptyHistory: all(s.emptyHistory).some(visible), historyKey, draftProof, sendReady,
  };
}

function sidebar(snapshot) {
  return [...new Set(snapshot.links.map(conversationId).filter(Boolean))];
}

function baselineFields(s, isNew) {
  return {
    baselineCaptured: true,
    isNew: isNew || (bareApp(s.url) && !s.turns.length),
    preUrl: s.url,
    preConversationId: conversationId(s.url),
    prevLastUserText: s.turns.at(-1)?.texts[0] || null,
    prevLastUserKey: s.turns.at(-1)?.key || null,
    baselineTextVersion: 1,
    sidebarBaseline: sidebar(s).slice(0, 5),
    sidebarKnownIds: sidebar(s),
    sidebarWasEmpty: s.emptyHistory && sidebar(s).length === 0,
  };
}

const knownIds = a => a.sidebarKnownIds || a.sidebarBaseline;
const freshId = (a, id) => id && id !== a.preConversationId && !knownIds(a).includes(id);
const newSidebarIds = (a, s) => sidebar(s).filter(id => freshId(a, id));
const sidebarReady = (a, s) => !s.historyDisabled && (a.sidebarBaseline.length
  ? sidebar(s).includes(a.sidebarBaseline[0])
  : a.sidebarWasEmpty && (s.emptyHistory || sidebar(s).length > 0));
const sameConversation = (a, s) => a.preConversationId
  ? a.preConversationId === conversationId(s.url)
  : a.preUrl === s.url;
const needsLegacyAnchor = a => !!a?.baselineCaptured && !a.isNew && a.baselineTextVersion === undefined;

function anchorIndex(a, s) {
  if (!a.prevLastUserText || !sameConversation(a, s)) return -1;
  const sameText = t => matchesPrompt(a.prevLastUserText, t.texts) ||
    (needsLegacyAnchor(a) && t.legacyText && space(a.prevLastUserText) === space(t.legacyText));
  const byKey = a.prevLastUserKey ? s.turns.findIndex(t => t.key === a.prevLastUserKey && sameText(t)) : -1;
  if (byKey >= 0) return byKey;
  const index = s.turns.findIndex(sameText);
  if (index < 0 || index !== s.turns.findLastIndex(sameText)) return -1;
  return a.prevLastUserKey && s.turns[index].key ? -1 : index;
}

function boundIndex(a, s, expected, candidateId) {
  if (!a) return !expected || matchesPrompt(expected, s.turns.at(-1)?.texts || [], true) ? s.turns.length - 1 : -2;
  if (!a.baselineCaptured) return -2;
  if (a.isNew) {
    const id = conversationId(s.url);
    // A bare editor can briefly show a sent turn before routing to its ID.
    if (!(bareApp(s.url) && !a.observedConversationId) && !(id && id === (candidateId || a.observedConversationId))) return -2;
    return matchesPrompt(a.prompt, s.turns[0]?.texts || []) ? 0 : -2;
  }
  if (!sameConversation(a, s)) return -2;
  if (a.observedTurnKey) {
    const verified = s.turns.findIndex(t => t.key === a.observedTurnKey && matchesPrompt(a.prompt, t.texts));
    if (verified >= 0) return verified;
  }
  const anchor = anchorIndex(a, s);
  if (anchor < 0) return -2;
  const match = s.turns.findIndex((t, i) => i > anchor && matchesPrompt(a.prompt, t.texts));
  return match >= 0 ? match : -2;
}

// Unversioned attempts predate the gesture latch. Their dispatch status is unknown.
const submissionUnverified = a => !!a && a.submissionMayHaveOccurred !== false;

// This proof is also used by the ask guard. Its inputs exclude reply text and
// sidebar ordering, which can change without changing the absence evidence.
function absenceProof(a, s, { draft = false } = {}) {
  if (!a.baselineCaptured || a.serverConfirmed || submissionUnverified(a) || s.gate || s.generating || !s.editorReady || s.historyDisabled) return null;
  if (!draft && (s.drafts.length || s.hasDraftAttachment || s.pendingUpload)) return null;
  if (a.isNew) {
    if (a.observedConversationId || !bareApp(s.url) || s.turns.length || !sidebarReady(a, s) || newSidebarIds(a, s).length) return null;
    return JSON.stringify(['new', sidebar(s).sort()]);
  }
  const anchor = anchorIndex(a, s);
  if (anchor < 0 || anchor !== s.turns.length - 1) return null;
  if ((!a.prevLastUserKey || s.turns[anchor].key !== a.prevLastUserKey) &&
      matchesPrompt(a.prompt, s.turns[anchor].texts)) return null;
  return JSON.stringify(['followup', a.preConversationId || a.preUrl, a.prevLastUserText]);
}

const attachmentHash = keys => hash(JSON.stringify(keys));

function attachmentsMatch(a, s) {
  if (s.pendingUpload) return false;
  if (!a.expectedAttachments) return !s.hasDraftAttachment;
  return s.attachmentKeys?.length === a.expectedAttachments && attachmentHash(s.attachmentKeys) === a.attachmentBatchHash;
}

function draftMatches(a, s) {
  return !!a && attachmentsMatch(a, s) && s.drafts.some(text => promptHash(text) === a.promptHash) &&
    !!absenceProof(a, s, { draft: true });
}

function progress(a, s, reply, hasMedia, reloaded) {
  const text = reply?.replyText || '';
  const fingerprint = hash(JSON.stringify([text.length, hash(text), s.generating, hasMedia, reply?.mediaProgress]));
  const progressChanged = fingerprint !== a.lastProgressHash;
  return {
    progressChanged,
    lastProgressHash: fingerprint,
    stagnantChecks: progressChanged || reloaded ? 0 : a.stagnantChecks + 1,
  };
}

async function checkPage(page, o, result, {
  attempt, read, save, inspect, beforeNavigate, wait, now, hydrateMs = 9000, stableMs = 2500, pollMs = 250,
}) {
  const deadline = now() + o.timeout;
  const navOptions = () => ({ waitUntil: 'domcontentloaded', timeout: Math.max(1, deadline - now()) });
  const persist = async patch => { if (attempt) attempt = await save(attempt, patch); };
  const readPage = async (trackUrl = true) => {
    const s = await read(page).catch(() => ({
      url: page.url(), gate: urlGate(page.url()), editorReady: false, generating: false, modelTurns: 0,
      drafts: [], turns: [], links: [], unreadable: true,
    }));
    result.conversationUrl = s.url;
    const id = conversationId(s.url);
    if (trackUrl && attempt?.baselineCaptured && attempt.isNew && !attempt.observedConversationId && freshId(attempt, id)) {
      await persist({ observedConversationId: id, dropVerified: null });
    }
    return s;
  };
  const gateResult = async s => {
    await persist({ dropVerified: null });
    return { ...result, ok: false, code: s.gate, state: 'GATE', reason: s.gate, safeToResend: false };
  };
  const poll = async (s, ready, budget = hydrateMs, trackUrl = true) => {
    const end = Math.min(deadline, now() + budget);
    while (!s.gate && !ready(s) && now() < end) {
      await wait(Math.min(pollMs, end - now()));
      s = await readPage(trackUrl);
    }
    return s;
  };
  const hasDraft = s => !!s.drafts?.length || s.hasDraftAttachment || s.pendingUpload;
  const expected = o.expectedPrompt;
  const indexOf = (s, candidateId) => boundIndex(attempt, s, expected, candidateId);
  const legacyBare = s => bareApp(s.url) || (o.regex === '^file://' && !s.turns.length);

  let s = await readPage();
  if (s.gate) return gateResult(s);
  const relatedUrl = url => attempt?.isNew && (url === attempt.preUrl || conversationId(url) === attempt.observedConversationId && !!attempt.observedConversationId);
  if (o.conversation !== undefined && o.conversation !== s.url && !(relatedUrl(o.conversation) && relatedUrl(s.url))) {
    return { ...result, ok: false, code: 'CONVERSATION_MISMATCH', state: 'UNCERTAIN', reason: 'CONVERSATION_MISMATCH' };
  }
  const wrongConversation = t => attempt?.baselineCaptured && (attempt.isNew
    ? !bareApp(t.url) && !(attempt.observedConversationId && attempt.observedConversationId === conversationId(t.url))
    : !sameConversation(attempt, t));
  let reload = o.reload || o.idleReload;
  if (reload) {
    if (hasDraft(s)) result.skippedReloadReason = 'draft_present';
    else if (s.unreadable) result.skippedReloadReason = 'precheck_unreadable';
    else if (!o.allowed.test(s.url)) result.skippedReloadReason = 'outside_app';
    else if (wrongConversation(s)) result.skippedReloadReason = 'conversation_changed';
    else if (o.idleReload && !o.reload && s.generating) result.skippedReloadReason = 'generating';
    else if (attempt?.reloadCount >= MAX_RELOADS) result.skippedReloadReason = 'reload_limit';
    else if (attempt?.reloadedAfterSend && s.generating && attempt.stagnantChecks < STAGNANT_FOR_RELOAD) result.skippedReloadReason = 'progressing';
    reload = !result.skippedReloadReason;
  }

  let failureReason = null;
  let recoveredFromSidebar = false;
  let sidebarChecked = 0;
  const navigationError = url => {
    result.warnings.push({ code: 'NAV_ERROR', conversationUrl: url });
    failureReason = 'NAV_ERROR';
  };
  const revealSidebar = async () => {
    await beforeNavigate();
    await page.evaluate(() => {
      const button = document.querySelector('button[data-test-id="side-nav-menu-button"], button[aria-label="Main menu"], button[aria-label="主菜单"], button[aria-label*="菜单" i][aria-expanded="false"], button[aria-label*="menu" i][aria-expanded="false"]');
      if (button && !button.disabled && button.getAttribute('aria-expanded') !== 'true') button.click();
    });
  };
  const navigate = async (url, previous, { trackUrl = true, firstRefresh = false } = {}) => {
    await beforeNavigate();
    const live = await readPage(trackUrl);
    if (live.gate || hasDraft(live) || live.unreadable || live.url !== previous.url || (!firstRefresh && live.generating)) {
      if (firstRefresh) result.skippedReloadReason = hasDraft(live) ? 'draft_present' : 'page_changed';
      return { s: live, navigated: false, blocked: true };
    }
    if (firstRefresh) await persist({ reloadCount: (attempt?.reloadCount || 0) + 1, dropVerified: null });
    let navigated = false;
    try {
      if (url) await page.goto(url, navOptions());
      else await page.reload(navOptions());
      navigated = true;
    } catch {
      result.conversationUrl = page.url();
      navigationError(url || page.url());
    }
    return { s: await readPage(trackUrl), navigated, blocked: false };
  };

  const waitForHydration = async start => {
    let previousSidebar = null;
    const hydrated = t => {
      if (hasDraft(t)) return true;
      if (!attempt?.baselineCaptured) return t.editorReady && (!conversationId(t.url) || t.turns.length > 0);
      if (!attempt.isNew) return anchorIndex(attempt, t) >= 0 || indexOf(t) >= 0;
      if (attempt.observedConversationId) return indexOf(t) >= 0 || (t.editorReady && t.turns.length > 0);
      if (!bareApp(t.url) || !t.editorReady || !sidebarReady(attempt, t)) {
        previousSidebar = null;
        return false;
      }
      const current = JSON.stringify(sidebar(t).sort());
      const stable = previousSidebar === current;
      previousSidebar = current;
      return stable;
    };
    if (o.reload && attempt?.baselineCaptured && attempt.isNew && !attempt.observedConversationId && bareApp(start.url) && !sidebarReady(attempt, start)) {
      const firstWait = Math.min(1500, hydrateMs);
      start = await poll(start, t => hasDraft(t) || attempt.observedConversationId || sidebarReady(attempt, t), firstWait);
      if (!start.gate && !start.unreadable && !hasDraft(start) && !start.generating && !attempt.observedConversationId && !sidebarReady(attempt, start)) {
        await revealSidebar();
        start = await readPage();
      }
      return poll(start, hydrated, hydrateMs - firstWait);
    }
    return poll(start, hydrated);
  };

  if (reload) {
    const knownUrl = attempt?.isNew && bareApp(s.url) && attempt.observedConversationId
      ? `${APP}/${attempt.observedConversationId}` : null;
    const change = await navigate(knownUrl, s, { firstRefresh: true });
    s = change.s;
    if (change.navigated) {
      result.reloaded = true;
      await persist({ reloadedAfterSend: true });
      if (!s.gate && !knownUrl && bareApp(s.url) && attempt?.observedConversationId && !hasDraft(s) && !s.generating) {
        s = (await navigate(`${APP}/${attempt.observedConversationId}`, s)).s;
      }
      s = await waitForHydration(s);
    }
    if (s.gate) return gateResult(s);
  }

  const recoverSidebar = async start => {
    const origUrl = start.url;
    const tracked = !!attempt?.baselineCaptured;
    const wanted = t => {
      if (tracked && !sidebarReady(attempt, t)) return [];
      const ids = tracked ? newSidebarIds(attempt, t) : null;
      const seen = new Set();
      return t.links.filter(url => {
        const id = conversationId(url);
        const key = id || url;
        if (seen.has(key) || !o.allowed.test(url) || (ids && !ids.includes(id)) || (!id && o.regex !== '^file://')) return false;
        seen.add(key);
        return true;
      }).slice(0, tracked ? undefined : 2);
    };
    if (!tracked && !wanted(start).length) {
      // Older callers without a baseline can still locate a positively
      // matching sidebar conversation. Their misses never authorize a resend.
      await revealSidebar();
      start = await poll(await readPage(), t => hasDraft(t) || t.generating || wanted(t).length > 0, Math.min(hydrateMs, 4000));
    }
    if (start.gate || hasDraft(start) || start.generating) return start;
    const candidates = wanted(start);
    if (!candidates.length) return start;
    failureReason = 'NEW_CHATS_DID_NOT_MATCH';
    let cursor = start;
    for (const url of candidates) {
      if (now() >= deadline) { failureReason = 'SIDEBAR_SCAN_TIMED_OUT'; break; }
      sidebarChecked++;
      const change = await navigate(url, cursor, { trackUrl: false });
      cursor = change.s;
      if (change.blocked || cursor.gate || hasDraft(cursor)) return cursor;
      if (!change.navigated) {
        if (cursor.generating) return cursor;
        continue;
      }
      const id = conversationId(url);
      if ((id && id !== conversationId(cursor.url)) || (!id && url !== cursor.url)) {
        navigationError(url);
        if (cursor.generating) return cursor;
        continue;
      }
      cursor = await poll(cursor, t => hasDraft(t) || (t.editorReady && t.turns.length > 0), hydrateMs, false);
      if (cursor.gate || hasDraft(cursor)) return cursor;
      if (indexOf(cursor, id) >= 0) {
        recoveredFromSidebar = true;
        failureReason = null;
        if (tracked) await persist({ observedConversationId: id, reloadedAfterSend: true, dropVerified: null });
        return cursor;
      }
      if (!cursor.editorReady || !cursor.turns.length) {
        if (failureReason !== 'NAV_ERROR') failureReason = 'NEW_CHAT_UNREADABLE';
        result.warnings.push({ code: 'NEW_CHAT_UNREADABLE', conversationUrl: url });
      }
      if (cursor.generating) return cursor;
    }
    if (cursor.url !== origUrl) {
      cursor = (await navigate(origUrl, cursor, { trackUrl: false })).s;
    }
    return cursor;
  };
  const canRecoverSidebar = t => !t.gate && !t.generating && !hasDraft(t) && indexOf(t) < 0 && (
    (attempt?.isNew && !attempt.observedConversationId && bareApp(t.url)) ||
    (!attempt && expected && legacyBare(t) && !t.turns.length)
  );
  if (result.reloaded && o.reload && canRecoverSidebar(s)) s = await recoverSidebar(s);
  if (s.gate) return gateResult(s);

  let dropVerified = null;
  const proof = !failureReason && attempt ? absenceProof(attempt, s) : null;
  if (proof && attempt.reloadedAfterSend) {
    if (attempt.dropVerified === proof) dropVerified = proof;
    else if (now() + stableMs <= deadline) {
      await wait(stableMs);
      s = await readPage();
      if (s.gate) return gateResult(s);
      if (proof === absenceProof(attempt, s)) dropVerified = proof;
      else if (result.reloaded && o.reload && canRecoverSidebar(s)) s = await recoverSidebar(s);
      if (s.gate) return gateResult(s);
    } else failureReason = 'STABILITY_CHECK_TIMED_OUT';
  }

  const index = indexOf(s);
  const turn = s.turns[index];
  const reply = index === -1 && !attempt && !expected ? s.orphanReply : turn?.reply;
  const scanned = { controls: [], images: [] };
  if (reply) {
    try { Object.assign(scanned, await inspect(page, s, index)); }
    catch { result.warnings.push({ code: 'REPLY_MEDIA_UNREADABLE' }); }
  }
  const media = Object.fromEntries(Object.keys(NO_MEDIA).map(kind => [kind, !!reply?.hasMedia[kind] || scanned.controls.some(c => c.visible && c.kind === kind)]));
  const promptFound = attempt || expected ? index >= 0 : null;
  const confirmed = !!(attempt && promptFound && attempt.reloadedAfterSend && (!attempt.isNew || conversationId(s.url) === attempt.observedConversationId && !!attempt.observedConversationId));
  const canSubmitDraft = !promptFound && !s.generating && attempt?.resendCount === 0 && draftMatches(attempt, s);
  let state = 'UNCERTAIN';
  let reason = failureReason;
  if (s.generating) {
    state = 'STILL_GENERATING';
    reason = promptFound === false ? 'GENERATING_WITHOUT_PROMPT_MATCH' : null;
  } else if (reply && (reply.replyText || Object.values(media).some(Boolean))) {
    state = 'REPLIED';
    reason = null;
  } else if (canSubmitDraft) {
    state = 'PROMPT_MISSING';
    reason = 'UNSENT_DRAFT_IN_COMPOSER';
  } else if (!promptFound && !attempt?.serverConfirmed && submissionUnverified(attempt) && !wrongConversation(s)) {
    reason = 'SUBMISSION_UNVERIFIED';
  } else if (hasDraft(s) && !promptFound) reason = 'UNVERIFIED_DRAFT_IN_COMPOSER';
  else if (promptFound) {
    state = 'STILL_GENERATING';
    reason = 'MATCHED_TURN_WAITING_FOR_REPLY';
  } else if (dropVerified) {
    state = 'PROMPT_MISSING';
    reason = attempt.resendCount === 0 ? 'VERIFIED_ABSENCE' : 'RESEND_LIMIT_REACHED';
  } else if (!reason) {
    if (attempt?.serverConfirmed) reason = 'CONFIRMED_TURN_NOT_VISIBLE';
    else if (s.historyDisabled) reason = 'HISTORY_DISABLED';
    else if (!s.editorReady && !s.turns.length) reason = 'BLANK_DOM';
    else if (wrongConversation(s)) reason = 'CONVERSATION_CHANGED';
    else if (attempt?.observedConversationId) reason = 'OBSERVED_ID_UNVERIFIED';
    else if (attempt?.isNew && !sidebarReady(attempt, s)) reason = 'SIDEBAR_NOT_HYDRATED';
    else if (attempt?.isNew && newSidebarIds(attempt, s).length) reason = 'SIDEBAR_CANDIDATES_UNVERIFIED';
    else if (!attempt?.baselineCaptured) reason = 'MISSING_BASELINE';
    else if (!attempt.isNew && anchorIndex(attempt, s) < 0) reason = 'MISSING_ANCHOR';
    else if (!attempt.reloadedAfterSend) reason = 'RELOAD_REQUIRED';
    else reason = 'ABSENCE_NOT_STABLE';
  }

  const change = attempt ? progress(attempt, s, reply, media, result.reloaded) : null;
  if (attempt) await persist({
    dropVerified,
    ...(confirmed ? { serverConfirmed: true, observedTurnKey: turn.key } : {}),
    ...change,
  });
  // A gesture claim can race with a read-only check without changing resendCount.
  if (state === 'PROMPT_MISSING' && submissionUnverified(attempt)) {
    state = 'UNCERTAIN';
    reason = 'SUBMISSION_UNVERIFIED';
  }
  const safeToResend = state === 'PROMPT_MISSING' && !!dropVerified && attempt?.resendCount === 0 && !attempt.serverConfirmed;
  return {
    ...result, ok: true, code: 'CHECK_OK', state, reason, generating: s.generating,
    userTurns: s.turns.length, modelTurns: s.modelTurns, promptFound, recoveredFromSidebar, sidebarChecked,
    lastUserText: (turn?.texts[0] || (!attempt ? s.turns.at(-1)?.texts[0] : '') || '').slice(0, 400),
    lastReplyText: reply?.replyText || '', hasMedia: media, inspect: scanned,
    attemptId: attempt?.attemptId ?? null, observedConversationId: attempt?.observedConversationId ?? null,
    serverConfirmed: attempt?.serverConfirmed ?? false, safeToResend,
    resendCount: attempt?.resendCount ?? 0, reloadCount: attempt?.reloadCount ?? Number(result.reloaded),
    hasDraft: s.drafts.length > 0, hasDraftAttachment: s.hasDraftAttachment,
    recommendedAction: canSubmitDraft && state === 'PROMPT_MISSING' ? 'submit_existing_draft' : null,
    progressChanged: change?.progressChanged ?? null, stagnantChecks: change?.stagnantChecks ?? 0,
    shouldReloadNext: !!attempt && state === 'STILL_GENERATING' && !hasDraft(s) && !wrongConversation(s) &&
      attempt.stagnantChecks >= STAGNANT_FOR_RELOAD && attempt.reloadCount < MAX_RELOADS,
  };
}

export {
  APP, MAX_RELOADS, STAGNANT_FOR_RELOAD, NO_MEDIA, absenceProof, anchorIndex, attachmentHash, attachmentsMatch, bareApp, baselineFields, boundIndex,
  checkPage, conversationId, draftMatches, freshId, matchesPrompt, needsLegacyAnchor, newSidebarIds, progress, promptHash, readGeminiDOM, sidebar,
  sidebarReady, submissionUnverified, urlGate,
};
