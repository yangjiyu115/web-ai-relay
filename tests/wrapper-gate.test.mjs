#!/usr/bin/env node
// Offline tests for bin/web-ai-relay security gatekeeper, port-owner guard,
// flag validation, and subcommand dispatch using isolated mock binaries.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..');
const WRAPPER_SRC = path.join(REPO_ROOT, 'bin', 'web-ai-relay');

const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'web-ai-relay-wrapper-test-'));

async function writeExec(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, content, { mode: 0o700 });
}

try {
  const traceFile = path.join(temp, 'trace.log');
  const relayHome = path.join(temp, 'relay-home');
  const outDir = path.join(temp, 'outputs');
  const fakeLsof = path.join(temp, 'mock-lsof');
  const fakePs = path.join(temp, 'mock-ps');
  const fakeOpen = path.join(temp, 'mock-open');
  const fakeNode = path.join(relayHome, 'runtime', 'bin', 'node');
  const fakeCli = path.join(relayHome, 'node_modules', 'ai-browser-bridge', 'dist', 'main.mjs');
  const fakePkg = path.join(relayHome, 'node_modules', 'ai-browser-bridge', 'package.json');
  const fakeMedia = path.join(relayHome, 'providers', 'gemini', 'gemini-media.mjs');
  const fakeProbe = path.join(relayHome, 'diagnostics', 'gemini-dom-probe.mjs');
  const patchedWrapper = path.join(temp, 'bin', 'web-ai-relay');

  await writeExec(
    fakeLsof,
    `#!/bin/sh
echo "lsof $*" >> "$TRACE_FILE"
case "\${MOCK_LSOF_MODE:-running}" in
  running) echo "4242" ;;
  stopped) ;;
esac
`
  );

  await writeExec(
    fakePs,
    `#!/bin/sh
echo "ps $*" >> "$TRACE_FILE"
case "\${MOCK_PS_MODE:-owned}" in
  owned) echo "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${relayHome}/home/.ai-browser-bridge/chrome-profile --remote-debugging-port=\${WEB_AI_RELAY_PORT:-9333}" ;;
  foreign) echo "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/tmp/some-other-profile" ;;
esac
`
  );

  await writeExec(
    fakeOpen,
    `#!/bin/sh
echo "open $*" >> "$TRACE_FILE"
`
  );

  await writeExec(
    fakeNode,
    `#!/bin/sh
echo "node" >> "$TRACE_FILE"
if [ "\${WEB_AI_RELAY_GUARD:-}" = 1 ]; then
  echo "ask-guard" >> "$TRACE_FILE"
fi
if [ "$1" = "-p" ]; then
  echo "0.10.0"
  exit 0
fi
printf '%s\\n' "$@"
`
  );

  await fs.mkdir(path.dirname(fakeCli), { recursive: true });
  await fs.writeFile(fakeCli, '// mock upstream cli\n');
  await fs.writeFile(fakePkg, JSON.stringify({ name: 'ai-browser-bridge', version: '0.10.0' }) + '\n');
  await fs.mkdir(path.dirname(fakeMedia), { recursive: true });
  await fs.writeFile(fakeMedia, '// mock media cli\n');
  await fs.mkdir(path.dirname(fakeProbe), { recursive: true });
  await fs.writeFile(fakeProbe, '// mock probe cli\n');

  const rawWrapper = await fs.readFile(WRAPPER_SRC, 'utf8');
  const testWrapper = rawWrapper
    .replaceAll('/usr/sbin/lsof', fakeLsof)
    .replaceAll('/bin/ps', fakePs)
    .replaceAll('/usr/bin/open', fakeOpen);
  await writeExec(patchedWrapper, testWrapper);

  async function runWrapper(args, extraEnv = {}) {
    await fs.writeFile(traceFile, '');
    const res = spawnSync(patchedWrapper, args, {
      encoding: 'utf8',
      env: {
        PATH: '/usr/bin:/bin',
        HOME: path.join(temp, 'user-home'),
        WEB_AI_RELAY_HOME: relayHome,
        WEB_AI_RELAY_OUT_DIR: outDir,
        TRACE_FILE: traceFile,
        ...extraEnv,
      },
    });
    const trace = await fs.readFile(traceFile, 'utf8');
    return { rc: res.status, stdout: res.stdout, stderr: res.stderr, trace };
  }

  // 1. Help & Version
  const helpRes = await runWrapper(['--help']);
  assert.equal(helpRes.rc, 0);
  assert.match(helpRes.stdout, /web-ai-relay v0\.1\.4/);
  assert.equal(helpRes.trace, '');

  const verRes = await runWrapper(['--version']);
  assert.equal(verRes.rc, 0);
  assert.match(verRes.stdout, /web-ai-relay 0\.1\.4 \(ai-browser-bridge 0\.10\.0\)/);

  // 2. Blocked flags rejected BEFORE lsof/ps/node
  const blockedFlagCases = [
    ['ask', '--provider', 'gemini', '--image', 'hello'],
    ['ask', '--provider', 'gemini', '--image=true', 'hello'],
    ['conversations', '--provider', 'gemini', '--image=false'],
    ['thread', '--provider', 'gemini', '--image'],
    ['ask', '--provider', 'gemini', '--cdp-url', 'http://127.0.0.1:1234', 'hello'],
    ['ask', '--provider', 'gemini', '--cdp-url=http://127.0.0.1:1234', 'hello'],
    ['ask', '--provider', 'gemini', '--debug-port', '9222', 'hello'],
    ['ask', '--provider', 'gemini', '--debug-port=9222', 'hello'],
    ['ask', '--provider', 'gemini', '--allow-secret-file', 'hello'],
    ['ask', '--provider', 'gemini', '--detach', 'hello'],
    ['ask', '--provider', 'gemini', '--webhook', 'https://example.com', 'hello'],
    ['ask', '--provider', 'gemini', '--webhook=https://example.com', 'hello'],
    ['ask', '--provider', 'gemini', '--on-done', 'echo hi', 'hello'],
    ['ask', '--provider', 'gemini', '--on-done=echo', 'hello'],
    ['ask', 'missing-provider'],
    ['ask', '--provider', 'chatgpt', 'hello'],
    ['ask', '--provider=claude', 'hello'],
    ['media', 'fetch', '--kind', 'audio'],
    ['media', 'fetch', '--kind=audio'],
    ['media', 'fetch', '--kind', 'image', '--cdp-url', 'http://127.0.0.1:1234'],
    ['media', 'fetch', '--kind', 'file', '--allowed-url-regex=^file://'],
    ['media', 'reset', '--cdp-url=http://127.0.0.1:1234'],
    ['media', 'reset', '--allowed-url-regex', '^file://'],
    ['media', 'invalid-subcmd'],
    ['status', '--extra'],
    ['doctor', '--extra'],
    ['chrome', 'start'],
    ['probe', '--extra'],
    ['unknown-cmd'],
  ];

  for (const args of blockedFlagCases) {
    const r = await runWrapper(args);
    assert.equal(r.rc, 2, `Expected rc=2 for ${JSON.stringify(args)}, got ${r.rc} (${r.stderr})`);
    assert.equal(r.trace, '', `Expected zero lsof/ps/node activity for blocked ${JSON.stringify(args)}, got: ${r.trace}`);
  }

  // 3. Invalid port env var rejected immediately
  const badPort = await runWrapper(['status'], { WEB_AI_RELAY_PORT: 'not-a-port' });
  assert.equal(badPort.rc, 2);
  assert.equal(badPort.trace, '');

  // 4. Allowed ask / conversations / thread & `--` flag terminator
  const askRes = await runWrapper(['ask', '--provider', 'gemini', '--model', 'neon', '--reasoning', 'high', '--', '--image']);
  assert.equal(askRes.rc, 0);
  const askLines = askRes.stdout.trim().split('\n');
  assert.equal(askLines[0], fakeCli);
  assert.equal(askLines[1], 'ask');
  assert.equal(askLines[2], '--cdp-url=http://127.0.0.1:9333');
  assert.ok(askLines.includes('--image'));
  assert.match(askRes.trace, /^lsof .*\nps .*\nnode\nask-guard\n$/);

  const convRes = await runWrapper(['conversations', '--provider=gemini', '--json'], { WEB_AI_RELAY_PORT: '9444' });
  assert.equal(convRes.rc, 0);
  assert.ok(convRes.stdout.includes('--cdp-url=http://127.0.0.1:9444'));

  const threadRes = await runWrapper(['thread', '--provider', 'gemini', 'demo-chat', '--json']);
  assert.equal(threadRes.rc, 0);
  assert.ok(threadRes.stdout.includes(fakeCli));

  // 5. Allowed media subcommands
  for (const args of [
    ['media', 'fetch', '--kind', 'image', '--json'],
    ['media', 'fetch', '--kind=file', '--inspect-only'],
    ['media', 'fetch', '--kind', 'video', '--json'],
    ['media', 'check', '--reload-if-idle', '60', '--json'],
    ['media', 'submit-draft', '--json'],
    ['media', 'reset', '--json'],
  ]) {
    const r = await runWrapper(args);
    assert.equal(r.rc, 0, `Expected rc=0 for ${JSON.stringify(args)}, got ${r.rc} (${r.stderr})`);
    assert.ok(r.stdout.includes(fakeMedia));
    assert.ok(r.stdout.includes('--cdp-url=http://127.0.0.1:9333'));
    assert.match(r.trace, /^lsof .*\nps .*\nnode\n$/);
  }

  // 6. Probe, status, doctor, chrome stop, pilot-open
  const probeRes = await runWrapper(['probe']);
  assert.equal(probeRes.rc, 0);
  assert.equal(probeRes.stdout.trim(), fakeProbe);

  const statusRes = await runWrapper(['status']);
  assert.equal(statusRes.rc, 0);
  assert.ok(statusRes.stdout.includes(fakeCli));

  const doctorRes = await runWrapper(['doctor']);
  assert.equal(doctorRes.rc, 0);

  const stopRes = await runWrapper(['chrome', 'stop']);
  assert.equal(stopRes.rc, 0);

  const pilotRunning = await runWrapper(['pilot-open']);
  assert.equal(pilotRunning.rc, 0);
  assert.match(pilotRunning.stdout, /already running/);
  assert.ok(!pilotRunning.trace.includes('open '));

  const pilotStopped = await runWrapper(['pilot-open'], { MOCK_LSOF_MODE: 'stopped' });
  assert.equal(pilotStopped.rc, 0);
  assert.match(pilotStopped.trace, /open -gna Google Chrome/);
  assert.match(pilotStopped.trace, /--remote-debugging-port=9333/);
  assert.match(pilotStopped.trace, /--remote-debugging-address=127\.0\.0\.1/);

  // 7. Port-owner guard: foreign process owns port -> hard stop without node
  const foreignAsk = await runWrapper(['ask', '--provider', 'gemini', 'hello'], { MOCK_PS_MODE: 'foreign' });
  assert.equal(foreignAsk.rc, 1);
  assert.match(foreignAsk.stderr, /belongs to another process/);
  assert.ok(!foreignAsk.trace.includes('node'));

  const foreignMedia = await runWrapper(['media', 'check', '--json'], { MOCK_PS_MODE: 'foreign' });
  assert.equal(foreignMedia.rc, 3);
  assert.equal(JSON.parse(foreignMedia.stdout).code, 'CDP_OWNER_INVALID');
  assert.ok(!foreignMedia.trace.includes('node'));

  // 8. Stopped Chrome -> refuses ask (rc=1) and media (CDP_UNAVAILABLE rc=3)
  const stoppedAsk = await runWrapper(['ask', '--provider', 'gemini', 'hello'], { MOCK_LSOF_MODE: 'stopped' });
  assert.equal(stoppedAsk.rc, 1);
  assert.match(stoppedAsk.stderr, /pilot-open/);
  assert.ok(!stoppedAsk.trace.includes('node'));

  const stoppedMedia = await runWrapper(['media', 'check', '--json'], { MOCK_LSOF_MODE: 'stopped' });
  assert.equal(stoppedMedia.rc, 3);
  assert.equal(JSON.parse(stoppedMedia.stdout).code, 'CDP_UNAVAILABLE');
  assert.ok(!stoppedMedia.trace.includes('node'));

  console.log(`PASS wrapper-gate.test.mjs (${blockedFlagCases.length} blocked cases, port-owner guard, media/probe/pilot-open verified offline).`);
} finally {
  await fs.rm(temp, { recursive: true, force: true });
}
