#!/usr/bin/env node
// macOS installer for web-ai-relay v1 (Web Gemini relay + templated Agent Skill).
import fs from 'node:fs/promises';
import path from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { applyPatches } from './apply-patches.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const SKILL_NAME = 'gemini-web-relay';
const SKILL_TEMPLATE_PATH = path.join(REPO_ROOT, 'skills', SKILL_NAME, 'SKILL.md.tmpl');

const SKILL_TARGET_PATHS = Object.freeze({
  agents: ['.agents', 'skills', SKILL_NAME],
  claude: ['.claude', 'skills', SKILL_NAME],
  antigravity: ['.gemini', 'config', 'skills', SKILL_NAME],
  codebuddy: ['.codebuddy', 'skills', SKILL_NAME],
  codex: ['.codex', 'skills', SKILL_NAME],
});

function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function shellDoubleQuoteInner(value) {
  return String(value).replace(/[\\"$`]/g, '\\$&');
}

function renderSkillTemplate(templateText, { bridgeBin, outputDir, cdpPort }) {
  const rendered = templateText
    .replaceAll('{{BRIDGE_BIN}}', bridgeBin)
    .replaceAll('{{OUTPUT_DIR}}', outputDir)
    .replaceAll('{{CDP_PORT}}', String(cdpPort));
  const leftover = rendered.match(/\{\{[A-Z0-9_]+\}\}/g);
  if (leftover && leftover.length > 0) {
    throw new Error(`Unrendered template placeholder(s) remaining in SKILL.md: ${[...new Set(leftover)].join(', ')}`);
  }
  return rendered;
}

function parseSkillTargets(raw) {
  if (raw === undefined) return ['agents'];
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return [];
  const items = [...new Set(trimmed.split(',').map(s => s.trim().toLowerCase()).filter(Boolean))];
  for (const item of items) {
    if (!Object.prototype.hasOwnProperty.call(SKILL_TARGET_PATHS, item)) {
      throw new Error(`Unsupported --skills target '${item}'. Valid targets: ${Object.keys(SKILL_TARGET_PATHS).join(', ')}, none`);
    }
  }
  return items;
}

async function pathExists(p) {
  try {
    await fs.lstat(p);
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  }
}

async function installSkillTarget(canonicalSkillDir, targetSkillDir, dryRun) {
  if (dryRun) {
    return { target: targetSkillDir, mode: 'symlink (dry-run)' };
  }
  await fs.mkdir(path.dirname(targetSkillDir), { recursive: true });
  if (await pathExists(targetSkillDir)) {
    const st = await fs.lstat(targetSkillDir);
    if (st.isSymbolicLink()) {
      await fs.unlink(targetSkillDir);
      await fs.symlink(canonicalSkillDir, targetSkillDir, 'dir');
      return { target: targetSkillDir, mode: 'symlink_updated' };
    }
    if (st.isDirectory()) {
      // Preserve existing directory while updating SKILL.md cleanly.
      await fs.copyFile(path.join(canonicalSkillDir, 'SKILL.md'), path.join(targetSkillDir, 'SKILL.md'));
      return { target: targetSkillDir, mode: 'copied_into_existing_dir' };
    }
    throw new Error(`Skill target path exists and is neither a directory nor a symlink: ${targetSkillDir}`);
  }
  await fs.symlink(canonicalSkillDir, targetSkillDir, 'dir');
  return { target: targetSkillDir, mode: 'symlink_created' };
}

async function runInstall(opts = {}) {
  const userHome = path.resolve(opts.userHome || process.env.HOME || homedir());
  const relayHome = path.resolve(opts.home || path.join(userHome, '.local', 'web-ai-relay'));
  const binDir = path.resolve(opts.binDir || path.join(userHome, '.local', 'bin'));
  const outputDir = path.resolve(opts.outputDir || path.join(userHome, 'WebAIRelayOutputs'));
  const port = String(opts.port || '9333').trim();
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error(`Invalid --port '${port}'. Expected integer between 1 and 65535.`);
  }
  const dryRun = Boolean(opts.dryRun);
  const noNpm = Boolean(opts.noNpm);
  const skillTargets = Array.isArray(opts.skills) ? opts.skills : parseSkillTargets(opts.skills);

  const bridgeBin = path.join(binDir, 'web-ai-relay');
  const installedBin = path.join(relayHome, 'bin', 'web-ai-relay');
  const providerDir = path.join(relayHome, 'providers', 'gemini');
  const installedProbe = path.join(relayHome, 'diagnostics', 'gemini-dom-probe.mjs');
  const canonicalSkillDir = path.join(relayHome, 'skills', SKILL_NAME);
  const canonicalSkillFile = path.join(canonicalSkillDir, 'SKILL.md');
  const chromeProfileDir = path.join(relayHome, 'home', '.ai-browser-bridge', 'chrome-profile');

  const templateText = await fs.readFile(SKILL_TEMPLATE_PATH, 'utf8');
  const renderedSkill = renderSkillTemplate(templateText, {
    bridgeBin,
    outputDir,
    cdpPort: port,
  });

  const pkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const runtimePkg = {
    name: 'web-ai-relay-runtime',
    private: true,
    type: 'module',
    dependencies: pkg.dependencies,
  };

  const launcherScript = [
    '#!/bin/sh',
    '# Installed launcher for web-ai-relay. Overrides via WEB_AI_RELAY_* remain supported.',
    'set -eu',
    `export WEB_AI_RELAY_HOME="\${WEB_AI_RELAY_HOME:-${shellDoubleQuoteInner(relayHome)}}"`,
    `export WEB_AI_RELAY_PORT="\${WEB_AI_RELAY_PORT:-${shellDoubleQuoteInner(port)}}"`,
    `export WEB_AI_RELAY_OUT_DIR="\${WEB_AI_RELAY_OUT_DIR:-${shellDoubleQuoteInner(outputDir)}}"`,
    `exec ${shellSingleQuote(installedBin)} "$@"`,
    '',
  ].join('\n');

  const actions = [];
  const profilePreserved = await pathExists(chromeProfileDir);

  if (!dryRun) {
    // Private runtime directories (never touches existing chrome-profile!).
    for (const dir of [
      relayHome,
      path.join(relayHome, 'home'),
      path.join(relayHome, 'state'),
      path.join(relayHome, 'bin'),
      providerDir,
      path.join(relayHome, 'diagnostics'),
      canonicalSkillDir,
      outputDir,
    ]) {
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    }
    await fs.mkdir(binDir, { recursive: true });

    await fs.copyFile(path.join(REPO_ROOT, 'bin', 'web-ai-relay'), installedBin);
    await fs.chmod(installedBin, 0o755);
    for (const file of ['gemini-media.mjs', 'gemini-recovery.mjs']) {
      await fs.copyFile(path.join(REPO_ROOT, 'providers', 'gemini', file), path.join(providerDir, file));
    }
    await fs.chmod(path.join(providerDir, 'gemini-media.mjs'), 0o755);
    await fs.copyFile(path.join(REPO_ROOT, 'diagnostics', 'gemini-dom-probe.mjs'), installedProbe);
    await fs.chmod(installedProbe, 0o755);

    await fs.writeFile(path.join(relayHome, 'package.json'), JSON.stringify(runtimePkg, null, 2) + '\n', { mode: 0o600 });
    await fs.writeFile(bridgeBin, launcherScript, { mode: 0o755 });
    await fs.chmod(bridgeBin, 0o755);
    await fs.writeFile(canonicalSkillFile, renderedSkill, { mode: 0o644 });
  }

  actions.push(`runtime_home:${relayHome}`);
  actions.push(`launcher:${bridgeBin}`);
  actions.push(`rendered_skill:${canonicalSkillFile}`);

  let npmInstalled = false;
  let patchReport = null;
  if (!noNpm) {
    if (dryRun) {
      actions.push(`npm_install:${relayHome} (dry-run)`);
      actions.push(`apply_patches:${path.join(relayHome, 'node_modules', 'ai-browser-bridge')} (dry-run)`);
    } else {
      const npmBin = path.join(path.dirname(process.execPath), 'npm');
      const npmCmd = (await pathExists(npmBin)) ? npmBin : 'npm';
      const npmRes = spawnSync(npmCmd, ['install', '--omit=dev', '--no-audit', '--no-fund'], {
        cwd: relayHome,
        stdio: 'inherit',
        env: { ...process.env, PATH: `${path.dirname(process.execPath)}:${process.env.PATH || ''}` },
      });
      if (npmRes.status !== 0) {
        throw new Error(`npm install failed in ${relayHome} (exit code ${npmRes.status})`);
      }
      npmInstalled = true;
      patchReport = await applyPatches({
        targetDir: path.join(relayHome, 'node_modules', 'ai-browser-bridge'),
        dryRun: false,
      });
      actions.push(`npm_installed:${relayHome}`);
      actions.push(`patches_applied:${patchReport.results.map(r => `${r.patch}=${r.status}`).join(',')}`);
    }
  } else {
    actions.push('npm_skipped:--no-npm');
  }

  const installedSkills = [];
  for (const key of skillTargets) {
    const dest = path.join(userHome, ...SKILL_TARGET_PATHS[key]);
    const outcome = await installSkillTarget(canonicalSkillDir, dest, dryRun);
    installedSkills.push({ key, ...outcome });
  }

  return {
    ok: true,
    dryRun,
    noNpm,
    relayHome,
    binDir,
    bridgeBin,
    outputDir,
    port,
    profilePreserved,
    canonicalSkillFile,
    installedSkills,
    npmInstalled,
    patchReport,
    actions,
    nextSteps: [
      `1. Launch isolated Chrome and sign in to Gemini manually: ${bridgeBin} pilot-open`,
      `2. Verify runtime and DOM health: ${bridgeBin} status && ${bridgeBin} probe`,
      `3. Test a read-only check: ${bridgeBin} media check --json`,
    ],
  };
}

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      'dry-run': { type: 'boolean' },
      home: { type: 'string' },
      'bin-dir': { type: 'string' },
      port: { type: 'string' },
      'output-dir': { type: 'string' },
      skills: { type: 'string' },
      'no-npm': { type: 'boolean' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  if (values.help) {
    console.log(`Usage: node scripts/install.mjs [options]

Options:
  --dry-run              Preview planned installation without writing files
  --home <dir>           Isolated relay home (default: ~/.local/web-ai-relay)
  --bin-dir <dir>        Directory for web-ai-relay CLI launcher (default: ~/.local/bin)
  --port <port>          Loopback CDP port (default: 9333)
  --output-dir <dir>     Output directory for downloaded media (default: ~/WebAIRelayOutputs)
  --skills <list>        Comma-separated targets: agents,claude,antigravity,codebuddy,codex,none (default: agents)
  --no-npm               Skip npm install and upstream patch step (for offline/test runs)
  --json                 Print structured JSON summary
  -h, --help             Show this help
`);
    return 0;
  }

  try {
    const report = await runInstall({
      dryRun: values['dry-run'],
      home: values.home,
      binDir: values['bin-dir'],
      port: values.port,
      outputDir: values['output-dir'],
      skills: values.skills,
      noNpm: values['no-npm'],
    });
    if (values.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      const mode = report.dryRun ? ' (DRY RUN)' : '';
      console.log(`web-ai-relay macOS installation${mode} complete.`);
      console.log(`  Relay home:   ${report.relayHome}`);
      console.log(`  CLI launcher: ${report.bridgeBin}`);
      console.log(`  CDP port:     127.0.0.1:${report.port}`);
      console.log(`  Output dir:   ${report.outputDir}`);
      console.log(`  Skill file:   ${report.canonicalSkillFile}`);
      if (report.profilePreserved) {
        console.log('  Chrome profile: existing isolated profile preserved untouched.');
      }
      if (report.installedSkills.length > 0) {
        console.log('  Skill targets:');
        for (const s of report.installedSkills) {
          console.log(`    - ${s.key}: ${s.target} (${s.mode})`);
        }
      }
      console.log('\nNext steps (manual sign-in required — web-ai-relay never automates login):');
      for (const step of report.nextSteps) {
        console.log(`  ${step}`);
      }
    }
    return 0;
  } catch (e) {
    if (values.json) {
      console.log(JSON.stringify({ ok: false, error: String(e.message || e) }, null, 2));
    } else {
      console.error(`install error: ${e.message || e}`);
    }
    return 1;
  }
}

export { SKILL_TARGET_PATHS, renderSkillTemplate, parseSkillTargets, runInstall, main };
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
