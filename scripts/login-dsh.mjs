import { readFile, stat } from 'node:fs/promises';
import { dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { existsSync } from 'node:fs';
const { DshHost } = await import(existsSync(new URL('./dshHost.mjs', import.meta.url))
  ? './dshHost.mjs' : '../web/server/dshHost.mjs');

// A linked development worktree must share the production checkout's lease,
// since both use the same independent DshHome. Host-only deployments use
// their own checkout root.
const checkout = fileURLToPath(new URL('../', import.meta.url));
let root = checkout;
try {
  const marker = resolve(checkout, '.git');
  if ((await stat(marker)).isFile()) {
    const value = /^gitdir: (.+)$/m.exec(await readFile(marker, 'utf8'))?.[1]?.trim();
    if (!value) throw Error('DSH_WORKTREE_INVALID');
    const gitdir = resolve(checkout, value);
    const common = resolve(gitdir, (await readFile(resolve(gitdir, 'commondir'), 'utf8')).trim());
    if (basename(common) !== '.git') throw Error('DSH_WORKTREE_INVALID');
    root = dirname(common);
  }
} catch (error) { if (error.code !== 'ENOENT') throw error; }

const host = new DshHost({ root, openBrowser: true, progress: event => {
  console.log(event.phase + ' DSH ' + event.version);
} });
const input = createInterface({ input: process.stdin, output: process.stdout });
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  input.close();
  await host.stop();
}
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
try {
  console.log('Starting the independent DSH Web profile. First startup installs the official npm runtime if needed.');
  console.log('Runtime store: ' + host.store);
  console.log('Independent DshHome: ' + host.home);
  await host.start();
  console.log('Native DSH Web Host is ready. Sign-in is a separate step.');
  console.log('Use the native browser page to sign in or configure the provider. Do not paste secrets into this terminal.');
  await input.question('When finished, press Enter to verify the model catalog and close this login host. ');
  const peer = await host.connect('none');
  try {
    const catalog = await peer.call('session/modelCatalog');
    const count = Array.isArray(catalog?.groups) ? catalog.groups.reduce((n, g) => n + (Array.isArray(g.models) ? g.models.length : 0), 0) : 0;
    console.log('Available models: ' + count);
    if (!count) { console.log('No model is available yet; check the native account/provider settings.'); process.exitCode = 1; }
  } finally { peer.close(); }
} catch (error) {
  console.error(/^DSH_[A-Z_]+$/.test(error?.message) ? error.message : /^E[A-Z0-9_]+$/.test(error?.code ?? '') ? 'DSH_LOGIN_FAILED: ' + error.code : 'DSH_LOGIN_UNCONFIRMED');
  process.exitCode = 1;
} finally { await stop(); }
