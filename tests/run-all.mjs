#!/usr/bin/env node
// Runs the complete offline test suite for web-ai-relay.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const TESTS = [
  'wrapper-gate.test.mjs',
  'media-cdp.test.mjs',
  'sidebar-recovery.test.mjs',
  'anti-double-send.test.mjs',
  'gemini-ask.test.mjs',
  'installer-and-skill.test.mjs',
];

let failed = 0;
for (const file of TESTS) {
  const fullPath = path.join(TEST_DIR, file);
  const res = spawnSync(process.execPath, [fullPath], { stdio: 'inherit' });
  if (res.status !== 0) {
    console.error(`FAIL ${file} (exit code ${res.status})`);
    failed += 1;
  }
}

if (failed > 0) {
  console.error(`\nTest suite FAILED: ${failed}/${TESTS.length} suite(s) failed.`);
  process.exit(1);
}
console.log(`\nALL ${TESTS.length}/${TESTS.length} OFFLINE TEST SUITES PASSED.`);
