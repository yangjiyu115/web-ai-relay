#!/usr/bin/env node
// Repository-wide zero-PII and zero-hardcoded-personal-path linter.
// Scans all tracked and untracked (non-ignored) repository files.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

const SAFE_USER_PLACEHOLDERS = new Set([
  'user',
  'username',
  'yourname',
  'your-user',
  'example',
  'alice',
  'bob',
  'demo',
  'test',
  'runner',
]);

// Patterns designed to catch personal home paths, real conversation hex IDs,
// private machine folder names, and accidental secrets/cookies without embedding
// any personal PII literals inside this linter itself.
const RULES = [
  {
    name: 'hardcoded_macos_home_path',
    regex: /\/Users\/([A-Za-z][A-Za-z0-9._-]*)/g,
    allowMatch: m => SAFE_USER_PLACEHOLDERS.has(m[1].toLowerCase()),
  },
  {
    name: 'hardcoded_linux_home_path',
    regex: /(?:^|[\s"'`(=:])\/home\/([A-Za-z][A-Za-z0-9._-]*)/g,
    allowMatch: m => SAFE_USER_PLACEHOLDERS.has(m[1].toLowerCase()),
  },
  {
    name: 'hardcoded_windows_home_path',
    regex: /[A-Za-z]:\\Users\\([A-Za-z][A-Za-z0-9._-]*)/g,
    allowMatch: m => SAFE_USER_PLACEHOLDERS.has(m[1].toLowerCase()),
  },
  {
    name: 'real_gemini_hex_conversation_id',
    regex: /gemini\.google\.com\/app\/[0-9a-f]{12,}/gi,
  },
  {
    name: 'private_pilot_dir_reference',
    regex: /ai-browser-bridge-v10|openmausbot/gi,
  },
  {
    name: 'private_output_or_workspace_name',
    regex: /Gemini\u7f51\u9875\u4ea7\u7269|gemini\u6865|orca-paste-/g,
  },
  {
    name: 'private_key_or_token',
    regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{35}|__Secure-[13]PSID/g,
  },
];

function listRepoFiles() {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: REPO_ROOT, encoding: 'utf8' });
  const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: REPO_ROOT, encoding: 'utf8' });
  const all = [...tracked.split('\0'), ...untracked.split('\0')].filter(Boolean);
  return [...new Set(all)].sort();
}

async function scanFile(relPath) {
  const fullPath = path.join(REPO_ROOT, relPath);
  const stat = await fs.lstat(fullPath).catch(() => null);
  if (!stat || !stat.isFile()) return [];
  const raw = await fs.readFile(fullPath);
  // Skip binary files.
  if (raw.includes(0)) return [];
  const text = raw.toString('utf8');
  const lines = text.split('\n');
  const findings = [];
  const isSelf = relPath === 'scripts/lint-pii.mjs';
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const rule of RULES) {
      if (isSelf && (rule.name === 'private_pilot_dir_reference' || rule.name === 'private_output_or_workspace_name' || rule.name === 'private_key_or_token')) {
        continue;
      }
      rule.regex.lastIndex = 0;
      let m;
      while ((m = rule.regex.exec(line)) !== null) {
        if (rule.allowMatch && rule.allowMatch(m)) continue;
        findings.push({
          file: relPath,
          line: i + 1,
          rule: rule.name,
          match: m[0],
        });
      }
    }
  }
  return findings;
}

async function main() {
  const files = listRepoFiles();
  const findings = [];
  for (const relPath of files) {
    findings.push(...await scanFile(relPath));
  }
  if (findings.length > 0) {
    console.error(`FAIL lint:pii — found ${findings.length} violation(s) across ${files.length} files:`);
    for (const f of findings) {
      console.error(`  ${f.file}:${f.line} [${f.rule}] ${f.match}`);
    }
    return 1;
  }
  console.log(`PASS lint:pii — scanned ${files.length} files, 0 PII or secret violations found.`);
  return 0;
}

export { main, scanFile, RULES };
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
