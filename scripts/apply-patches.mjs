#!/usr/bin/env node
// Idempotent patch applier for upstream ai-browser-bridge@0.10.0.
import fs from 'node:fs/promises';
import path from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const EXPECTED_VERSION = '0.10.0';
const PATCH_DIR = path.join(REPO_ROOT, 'patches', `ai-browser-bridge-${EXPECTED_VERSION}`);

// Active ordered patch stack. gemini-item129.patch is preserved in PATCH_DIR as
// a superseded historical baseline whose changes are folded into gemini-zh-selectors.patch.
const ACTIVE_PATCHES = [
  {
    name: 'gemini-zh-selectors.patch',
    target: 'dist/reply-listener-BUDa3EYt.mjs',
    markers: [
      'async findOrOpenGeminiPage()',
      'async function chooseGeminiModel(page, model)',
      'async function chooseGeminiReasoning(page, level)',
      'const geminiModelAliases = new Map([',
    ],
  },
  {
    name: 'gemini-phase0-silent-list.patch',
    target: 'dist/reply-listener-BUDa3EYt.mjs',
    markers: [
      'findOpenGeminiReadPage()',
      'browser.findOpenGeminiReadPage()',
    ],
  },
  {
    name: 'main-gemini-model-out.patch',
    target: 'dist/main.mjs',
    markers: [
      'Gemini Thinking level',
      'if (reply.provider === "gemini")',
    ],
  },
  {
    name: 'gemini-attempt-hooks.patch',
    target: 'dist/reply-listener-BUDa3EYt.mjs',
    markers: ['await guardGeminiAsk(request)', 'await recordGeminiBaseline(page, relayAttemptId)'],
  },
  {
    name: 'main-relay-guard-exit.patch',
    target: 'dist/main.mjs',
    markers: ['message.startsWith(\'{"ok":false,"code":"RELAY_\') ? 4 : 1'],
  },
  {
    name: 'gemini-attachment-and-recovery-v012.patch',
    target: 'dist/reply-listener-BUDa3EYt.mjs',
    markers: [
      'await relay.claimGeminiSubmission(page, relayAttemptId)',
      'relay.uploadGeminiAttachments(page, relayAttemptId, files, menu)',
      'await relay.sendGeminiAttachmentPrompt(page, relayAttemptId, askRequest.prompt)',
    ],
  },
];

async function fileExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function resolveDefaultTargetDir() {
  const relayHome = process.env.WEB_AI_RELAY_HOME
    ? path.resolve(process.env.WEB_AI_RELAY_HOME)
    : path.join(homedir(), '.local', 'web-ai-relay');
  const candidates = [
    path.join(relayHome, 'node_modules', 'ai-browser-bridge'),
    path.join(REPO_ROOT, 'node_modules', 'ai-browser-bridge'),
  ];
  for (const dir of candidates) {
    if (await fileExists(path.join(dir, 'package.json'))) return dir;
  }
  return candidates[1];
}

function runPatch(cwd, patchFile, extraArgs) {
  return spawnSync('/usr/bin/patch', ['-p1', '--batch', '--forward', ...extraArgs, '-i', patchFile], {
    cwd,
    encoding: 'utf8',
  });
}

async function applyPatches({ targetDir, patchDir = PATCH_DIR, dryRun = false, force = false } = {}) {
  const resolvedTarget = path.resolve(targetDir || await resolveDefaultTargetDir());
  const pkgPath = path.join(resolvedTarget, 'package.json');
  if (!await fileExists(pkgPath)) {
    throw new Error(`ai-browser-bridge package not found at ${resolvedTarget}. Run 'npm install' first.`);
  }
  const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'));
  if (!force && pkg.version !== EXPECTED_VERSION) {
    throw new Error(`Expected ai-browser-bridge@${EXPECTED_VERSION}, found ${pkg.version || 'unknown'} at ${resolvedTarget}.`);
  }

  let workDir = resolvedTarget;
  let tempDir = null;
  if (dryRun) {
    tempDir = await fs.mkdtemp(path.join(tmpdir(), 'web-ai-relay-patch-dryrun-'));
    const uniqueTargets = [...new Set(ACTIVE_PATCHES.map(p => p.target))];
    for (const rel of uniqueTargets) {
      const src = path.join(resolvedTarget, rel);
      if (!await fileExists(src)) {
        await fs.rm(tempDir, { recursive: true, force: true });
        throw new Error(`Missing upstream target file: ${src}`);
      }
      const dst = path.join(tempDir, rel);
      await fs.mkdir(path.dirname(dst), { recursive: true });
      await fs.copyFile(src, dst);
    }
    workDir = tempDir;
  }

  const results = [];
  try {
    for (const spec of ACTIVE_PATCHES) {
      const patchFile = path.join(patchDir, spec.name);
      const targetFile = path.join(workDir, spec.target);
      if (!await fileExists(patchFile)) {
        throw new Error(`Missing patch file: ${patchFile}`);
      }
      if (!await fileExists(targetFile)) {
        throw new Error(`Missing upstream target file: ${path.join(resolvedTarget, spec.target)}`);
      }

      const content = await fs.readFile(targetFile, 'utf8');
      const alreadyApplied = spec.markers.every(m => content.includes(m));
      if (alreadyApplied) {
        results.push({ patch: spec.name, target: spec.target, status: 'already_applied' });
        continue;
      }

      const check = runPatch(workDir, patchFile, ['--dry-run']);
      if (check.status !== 0) {
        throw new Error(
          `Patch ${spec.name} failed dry-run against ${spec.target}:\n${(check.stdout || '') + (check.stderr || '')}`
        );
      }

      if (!dryRun) {
        const backupFile = `${targetFile}.orig-v${EXPECTED_VERSION}`;
        if (!await fileExists(backupFile)) {
          await fs.copyFile(targetFile, backupFile);
        }
      }

      const applied = runPatch(workDir, patchFile, []);
      if (applied.status !== 0) {
        throw new Error(
          `Patch ${spec.name} failed to apply to ${spec.target}:\n${(applied.stdout || '') + (applied.stderr || '')}`
        );
      }

      const updated = await fs.readFile(targetFile, 'utf8');
      if (!spec.markers.every(m => updated.includes(m))) {
        throw new Error(`Post-apply verification failed for ${spec.name} on ${spec.target}`);
      }
      results.push({ patch: spec.name, target: spec.target, status: dryRun ? 'would_apply' : 'applied' });
    }
  } finally {
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
  }

  return {
    ok: true,
    targetDir: resolvedTarget,
    version: pkg.version,
    dryRun,
    results,
  };
}

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      'target-dir': { type: 'string' },
      'dry-run': { type: 'boolean' },
      force: { type: 'boolean' },
      json: { type: 'boolean' },
    },
  });

  try {
    const report = await applyPatches({
      targetDir: values['target-dir'],
      dryRun: !!values['dry-run'],
      force: !!values.force,
    });
    if (values.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      const mode = report.dryRun ? ' (dry-run)' : '';
      console.log(`ai-browser-bridge@${report.version} patch check${mode}: ${report.targetDir}`);
      for (const r of report.results) {
        console.log(`  - ${r.patch} -> ${r.target}: ${r.status}`);
      }
    }
    return 0;
  } catch (e) {
    if (values.json) {
      console.log(JSON.stringify({ ok: false, error: String(e.message || e) }, null, 2));
    } else {
      console.error(`apply-patches error: ${e.message || e}`);
    }
    return 1;
  }
}

export { ACTIVE_PATCHES, applyPatches, main };
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
