import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { installedRuntime, latestRuntime, runtimeInfo, selectRuntimeVersion, selectedRuntime, stageRuntime, validVersion, rollbackRuntime } from '../scripts/managed-runtime.mjs';

async function fixture(t) {
  await mkdir(join(process.cwd(), '.tmp'), { recursive: true });
  const root = await mkdtemp(join(process.cwd(), '.tmp', 'managed-runtime-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function fakeInstall(root, args) {
  const dir = args[args.indexOf('--prefix') + 1];
  const spec = args.at(-1);
  const at = spec.lastIndexOf('@');
  const name = spec.slice(0, at), version = spec.slice(at + 1);
  const pkg = join(dir, 'node_modules', ...name.split('/'));
  await mkdir(join(pkg, 'lib'), { recursive: true });
  await writeFile(join(pkg, 'package.json'), JSON.stringify({name, version}));
  await writeFile(join(pkg, 'lib', 'bin.js'), 'console.log("dsh version")');
  for (const [component, files] of [
    ['dsh-web-app', ['lib/index.js', 'lib/startup.js', 'cordis.patch.yml']],
    ['dsh-web-frontend', ['dist/index.html']],
  ]) {
    const parent = join(dirname(pkg), component);
    for (const file of files) {
      await mkdir(dirname(join(parent, file)), {recursive:true});
      await writeFile(join(parent, file), 'fixture');
    }
    await writeFile(join(parent, 'package.json'), JSON.stringify({name:'@deepseek-ai/'+component, version}));
  }
  return { stdout: '' };
}

test('official channel and version validation', async () => {
  assert.equal(validVersion('codex', '0.177.3'), true);
  assert.equal(validVersion('codex', '0.177.3-alpha.1'), false);
  assert.equal(validVersion('dsh', '0.2.2-rc.5'), true);
  assert.equal(validVersion('dsh', '0.3.0-alpha.1'), false);
  assert.equal(validVersion('dsh', '../../x'), false);
  assert.equal(validVersion('__proto__', '0.1.0'), false);
  assert.equal(await latestRuntime('.', 'dsh', async (_, args) => {
    assert.deepEqual(args, ['view', '@deepseek-ai/dsh@latest', 'version', '--json']);
    return { stdout: '"0.2.2-rc.5"' };
  }), '0.2.2-rc.5');
});
test('staging does not select, overwrite or remove active runtime', async t => {
  const root = await fixture(t);
  const stage = version => stageRuntime(root, 'dsh', version, {
    runNpm: fakeInstall, probe: async () => ({ stdout: 'dsh ' + version }),
  });
  await stage('0.2.2-rc.4');
  assert.equal((await runtimeInfo(root, 'dsh')).active, null);
  await selectRuntimeVersion(root, 'dsh', '0.2.2-rc.4');
  await stage('0.2.2-rc.5');
  assert.equal((await selectedRuntime(root, 'dsh')).version, '0.2.2-rc.4');
  await selectRuntimeVersion(root, 'dsh', '0.2.2-rc.5');
  assert.equal((await selectedRuntime(root, 'dsh')).version, '0.2.2-rc.5');
  assert.equal((await installedRuntime(root, 'dsh', '0.2.2-rc.4')).version, '0.2.2-rc.4');
  await selectRuntimeVersion(root, 'dsh', '0.2.2-rc.4');
  assert.equal((await selectedRuntime(root, 'dsh')).version, '0.2.2-rc.4');
});
test('failed package version probe cannot publish or change selected runtime', async t => {
  const root = await fixture(t);
  await stageRuntime(root, 'dsh', '0.2.2-rc.4', {
    runNpm: fakeInstall, probe: async () => ({ stdout: 'dsh 0.2.2-rc.4' }),
  });
  await selectRuntimeVersion(root, 'dsh', '0.2.2-rc.4');
  await assert.rejects(stageRuntime(root, 'dsh', '0.2.2-rc.5', {
    runNpm: fakeInstall, probe: async () => ({ stdout: 'dsh 0.2.2-rc.3' }),
  }), /RUNTIME_VERSION_MISMATCH/);
  await assert.rejects(selectRuntimeVersion(root, 'dsh', '0.2.2-rc.5'));
  assert.equal((await selectedRuntime(root, 'dsh')).version, '0.2.2-rc.4');
});
test('foreign unmarked directories are never replaced by an installer', async t => {
  const root = await fixture(t);
  const dir = join(root,'.runtime','managed','dsh','1.0.0');
  await mkdir(dir, {recursive:true});
  await writeFile(join(dir,'keep'),'owned');
  await assert.rejects(stageRuntime(root,'dsh','1.0.0'), /RUNTIME_NOT_READY/);
  assert.equal(await readFile(join(dir,'keep'),'utf8'),'owned');
});
test('reject missing Web profile assets before running a DSH probe', async t => {
  const root = await fixture(t);
  await assert.rejects(stageRuntime(root,'dsh','1.0.0',{
    runNpm:async (dir,args) => {
      await fakeInstall(dir,args);
      await rm(join(args[args.indexOf('--prefix')+1],'node_modules','@deepseek-ai','dsh-web-frontend','dist','index.html'));
    }, probe: async () => assert.fail('must not run CLI'),
  }), /ENOENT/);
  assert.equal((await runtimeInfo(root,'dsh')).active,null);
});
test('selection checks concurrent changes and rollback verifies its expected version', async t => {
  const root = await fixture(t);
  for (const version of ['1.0.0','2.0.0']) {
    await stageRuntime(root,'dsh',version,{runNpm:fakeInstall,probe:async()=>({stdout:version})});
    await selectRuntimeVersion(root,'dsh',version);
  }
  await assert.rejects(selectRuntimeVersion(root,'dsh','1.0.0',null),/RUNTIME_SELECTION_CHANGED/);
  await assert.rejects(rollbackRuntime(root,'dsh','1.0.0'),/RUNTIME_ROLLBACK_UNAVAILABLE/);
  assert.equal((await rollbackRuntime(root,'dsh','2.0.0')).version,'1.0.0');
});
test('concurrent stages for the same engine are rejected', async t => {
  const root = await fixture(t);
  let release, entered;
  const waiting = new Promise(r => { release = r; });
  const ready = new Promise(r => { entered = r; });
  const running = stageRuntime(root, 'dsh', '0.2.2-rc.4', {
    runNpm: async (...args) => { entered(); await waiting; return fakeInstall(...args); },
    probe: async () => ({ stdout: 'dsh 0.2.2-rc.4' }),
  });
  await ready;
  try {
    await assert.rejects(stageRuntime(root, 'dsh', '0.2.2-rc.5', { runNpm: fakeInstall }), /RUNTIME_BUSY/);
  } finally { release(); await running; }
});
