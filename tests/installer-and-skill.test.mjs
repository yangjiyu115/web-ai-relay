#!/usr/bin/env node
// Offline tests for scripts/install.mjs, skills/gemini-web-relay/SKILL.md.tmpl rendering,
// and scripts/apply-patches.mjs error/guard behavior.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { renderSkillTemplate, parseSkillTargets, runInstall, SKILL_TARGET_PATHS } from '../scripts/install.mjs';
import { applyPatches } from '../scripts/apply-patches.mjs';
import { stageUpstream } from './upstream-fixture.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..');
const INSTALL_SCRIPT = path.join(REPO_ROOT, 'scripts', 'install.mjs');
const TEMPLATE_FILE = path.join(REPO_ROOT, 'skills', 'gemini-web-relay', 'SKILL.md.tmpl');
const PATCH_DIR = path.join(REPO_ROOT, 'patches', 'ai-browser-bridge-0.10.0');
const oldPatches = [
  'gemini-zh-selectors.patch', 'gemini-phase0-silent-list.patch', 'main-gemini-model-out.patch',
  'gemini-attempt-hooks.patch', 'main-relay-guard-exit.patch',
];
const releasePatch = 'gemini-attachment-and-recovery-v012.patch';

const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'web-ai-relay-install-test-'));

try {
  // 1. Direct template rendering test & leftover placeholder detection
  const templateRaw = await fs.readFile(TEMPLATE_FILE, 'utf8');
  assert.ok(templateRaw.includes('{{BRIDGE_BIN}}'));
  assert.ok(templateRaw.includes('{{OUTPUT_DIR}}'));
  assert.ok(templateRaw.includes('{{CDP_PORT}}'));

  const rendered = renderSkillTemplate(templateRaw, {
    bridgeBin: '/opt/demo/bin/web-ai-relay',
    outputDir: '/opt/demo/outputs',
    cdpPort: '9555',
  });
  assert.equal(rendered.match(/\{\{[^}]+\}\}/g), null, 'Rendered SKILL.md must have zero leftover {{...}} tokens');
  assert.ok(rendered.includes('/opt/demo/bin/web-ai-relay'));
  assert.ok(rendered.includes('/opt/demo/outputs'));
  assert.ok(rendered.includes('9555'));
  // Verify core iron laws survived in template
  for (const needle of [
    '--reload-if-idle 60',
    '--file',
    'STILL_GENERATING',
    'PROMPT_MISSING',
    'UNCERTAIN',
    'shouldReloadNext',
    'safeToResend',
    'media submit-draft --json',
    '--timeout 45000',
    '--timeout 60000',
    'recoveredFromSidebar',
    'media fetch --kind image',
    'media fetch --kind file',
    'media fetch --kind video',
    'display_markdown',
    '状态：',
  ]) {
    assert.ok(rendered.includes(needle), `Missing required skill rule/token: ${needle}`);
  }

  assert.throws(
    () => renderSkillTemplate('hello {{UNKNOWN_TOKEN}}', { bridgeBin: 'a', outputDir: 'b', cdpPort: '9333' }),
    /Unrendered template placeholder/
  );

  // 2. Skill target parser validation
  assert.deepEqual(parseSkillTargets('agents,claude,antigravity,codebuddy,codex'), ['agents', 'claude', 'antigravity', 'codebuddy', 'codex']);
  assert.deepEqual(parseSkillTargets('none'), []);
  assert.throws(() => parseSkillTargets('agents,invalid-tool'), /Unsupported --skills target/);

  // 3. CLI --dry-run creates zero files
  const dryHome = path.join(temp, 'dry-user-home');
  const dryRelay = path.join(dryHome, '.local', 'web-ai-relay');
  const dryBin = path.join(dryHome, '.local', 'bin');
  const dryOut = path.join(dryHome, 'WebAIRelayOutputs');
  const dryProc = spawnSync(
    process.execPath,
    [
      INSTALL_SCRIPT,
      '--dry-run',
      '--no-npm',
      '--home', dryRelay,
      '--bin-dir', dryBin,
      '--output-dir', dryOut,
      '--port', '9444',
      '--skills', 'agents,claude,antigravity,codebuddy,codex',
      '--json',
    ],
    { encoding: 'utf8', env: { ...process.env, HOME: dryHome } }
  );
  assert.equal(dryProc.status, 0, dryProc.stderr);
  const dryJson = JSON.parse(dryProc.stdout);
  assert.equal(dryJson.ok, true);
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.port, '9444');
  assert.equal(dryJson.installedSkills.length, 5);
  await assert.rejects(fs.stat(dryRelay), { code: 'ENOENT' });
  await assert.rejects(fs.stat(dryBin), { code: 'ENOENT' });

  // 4. Full temp-dir install (--no-npm) preserves existing Chrome profile & links all 5 skill dirs
  const userHome = path.join(temp, 'real-user-home');
  const relayHome = path.join(userHome, '.local', 'web-ai-relay');
  const binDir = path.join(userHome, '.local', 'bin');
  const outDir = path.join(userHome, 'MyRelayOutputs');
  const profileSentinelDir = path.join(relayHome, 'home', '.ai-browser-bridge', 'chrome-profile');
  const profileSentinelFile = path.join(profileSentinelDir, 'SENTINEL-LOGIN-DO-NOT-TOUCH');
  await fs.mkdir(profileSentinelDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(profileSentinelFile, 'signed-in-profile-data', { mode: 0o600 });

  const report = await runInstall({
    userHome,
    home: relayHome,
    binDir,
    outputDir: outDir,
    port: '9444',
    skills: 'agents,claude,antigravity,codebuddy,codex',
    noNpm: true,
    dryRun: false,
  });
  assert.equal(report.ok, true);
  assert.equal(report.profilePreserved, true);
  assert.equal(await fs.readFile(profileSentinelFile, 'utf8'), 'signed-in-profile-data');

  // Verify rendered canonical skill and all 5 symlinks
  const canonicalText = await fs.readFile(report.canonicalSkillFile, 'utf8');
  assert.equal(canonicalText.match(/\{\{[^}]+\}\}/g), null);
  assert.ok(canonicalText.includes(path.join(binDir, 'web-ai-relay')));
  assert.ok(canonicalText.includes(outDir));
  assert.ok(canonicalText.includes('9444'));

  for (const key of Object.keys(SKILL_TARGET_PATHS)) {
    const linkDir = path.join(userHome, ...SKILL_TARGET_PATHS[key]);
    const st = await fs.lstat(linkDir);
    assert.ok(st.isSymbolicLink(), `Expected symlink for ${key} at ${linkDir}`);
    const linkedContent = await fs.readFile(path.join(linkDir, 'SKILL.md'), 'utf8');
    assert.equal(linkedContent, canonicalText);
  }

  // Verify installed launcher executes --help cleanly
  const launcherRes = spawnSync(path.join(binDir, 'web-ai-relay'), ['--help'], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: userHome },
  });
  assert.equal(launcherRes.status, 0, launcherRes.stderr);
  const installedMedia = await import(path.join(relayHome, 'providers', 'gemini', 'gemini-media.mjs'));
  assert.equal(typeof installedMedia.guardGeminiAsk, 'function');

  // 5. Verify apply-patches guards (missing package & version mismatch)
  const missingTarget = path.join(temp, 'no-such-pkg');
  await assert.rejects(() => applyPatches({ targetDir: missingTarget, dryRun: true }), /not found/);

  const wrongVerTarget = path.join(temp, 'wrong-ver-pkg');
  await fs.mkdir(wrongVerTarget, { recursive: true });
  await fs.writeFile(path.join(wrongVerTarget, 'package.json'), JSON.stringify({ name: 'ai-browser-bridge', version: '0.99.0' }));
  await assert.rejects(() => applyPatches({ targetDir: wrongVerTarget, dryRun: true }), /Expected ai-browser-bridge@0\.10\.0/);

  // 6. Exercise the actual upstream files once from each supported baseline.
  const clean = await stageUpstream(path.join(temp, 'clean-install'));
  const upgrade = await stageUpstream(path.join(temp, 'upgrade-install'));
  for (const name of oldPatches) {
    const applied = spawnSync('/usr/bin/patch', ['-p1', '--batch', '--forward', '-i', path.join(PATCH_DIR, name)],
      { cwd: upgrade.target, encoding: 'utf8' });
    assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  }
  let installedBundle;
  for (const { fixture, previous } of [{ fixture: clean, previous: 'applied' }, { fixture: upgrade, previous: 'already_applied' }]) {
    const before = await fs.readFile(fixture.listener, 'utf8');
    assert.doesNotMatch(before, /relay\.sendGeminiAttachmentPrompt/);
    const first = await applyPatches({ targetDir: fixture.target });
    assert.deepEqual(first.results.map(r => [r.patch, r.status]), [
      ...oldPatches.map(name => [name, previous]), [releasePatch, 'applied'],
    ]);
    const after = await fs.readFile(fixture.listener, 'utf8');
    assert.match(after, /await relay\.sendGeminiAttachmentPrompt/);
    const second = await applyPatches({ targetDir: fixture.target });
    assert.equal(second.results.filter(r => r.status === 'already_applied').length, 6);
    assert.equal(await fs.readFile(fixture.listener, 'utf8'), after);
    const validJavaScript = spawnSync(process.execPath, ['--check', fixture.listener], { encoding: 'utf8' });
    assert.equal(validJavaScript.status, 0, validJavaScript.stderr);
    if (installedBundle === undefined) installedBundle = after;
    else assert.equal(after, installedBundle);
  }
  console.log('PASS patch paths 2/2 (clean 0.10.0: 6 applied; v0.1.1: 5 kept, 1 applied; second pass: 6/6 already applied on each).');

  // 7. Release identifiers and failure instructions agree in the installed artifacts.
  const manifest = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(manifest.version, '0.1.2');
  assert.match(launcherRes.stdout, /web-ai-relay v0\.1\.2/);
  assert.match(canonicalText, /web-ai-relay v0\.1\.2/);
  assert.match(canonicalText, /正在发往网页 Gemini/);
  assert.doesNotMatch(canonicalText, /已发往网页 Gemini/);
  for (const code of ['RELAY_PRE_SEND_UNVERIFIED', 'RELAY_UPLOAD_INCOMPLETE', 'RELAY_DRAFT_PRESENT', 'RELAY_SUBMISSION_UNVERIFIED']) {
    assert.ok(canonicalText.includes(code), `Missing Skill handling for ${code}`);
  }
  assert.ok(Buffer.byteLength(templateRaw) >= 11500 && Buffer.byteLength(templateRaw) <= 12500);
  console.log('PASS installer-and-skill.test.mjs (dry-run, temp-dir install, 5 skill targets, profile preservation, patch guards, and release instructions).');
} finally {
  await fs.rm(temp, { recursive: true, force: true });
}
