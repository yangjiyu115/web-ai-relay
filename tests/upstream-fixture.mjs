import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const deps = fileURLToPath(new URL('../node_modules/', import.meta.url));
const installed = path.join(deps, 'ai-browser-bridge');
const providers = fileURLToPath(new URL('../providers/', import.meta.url));
const bundle = 'reply-listener-BUDa3EYt.mjs';

async function stageUpstream(home) {
  const target = path.join(home, 'node_modules', 'ai-browser-bridge');
  await fs.mkdir(path.join(target, 'dist'), { recursive: true });
  await fs.copyFile(path.join(installed, 'package.json'), path.join(target, 'package.json'));
  for (const distFile of [bundle, 'main.mjs']) {
    const source = path.join(installed, 'dist', distFile);
    const pristine = await fs.readFile(source + '.orig-v0.10.0').catch(err => {
      if (err.code !== 'ENOENT') throw err;
      return fs.readFile(source);
    });
    await fs.writeFile(path.join(target, 'dist', distFile), pristine);
  }
  await fs.symlink(path.join(deps, 'playwright-core'), path.join(home, 'node_modules', 'playwright-core'));
  await fs.symlink(providers, path.join(home, 'providers'));
  return { target, listener: path.join(target, 'dist', bundle) };
}

export { stageUpstream };
