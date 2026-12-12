import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const exec = promisify(execFile);
export const packages = Object.freeze({ codex: '@openai/codex', dsh: '@deepseek-ai/dsh' });
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-rc\.(0|[1-9]\d*))?$/;
const READY = '.mobileui-ready.json';
const REGISTRY = 'https://registry.npmjs.org';
const json = async path => JSON.parse(await readFile(path, 'utf8'));

export function validVersion(engine, version) {
  return typeof engine === 'string' && Object.hasOwn(packages, engine) && typeof version === 'string' && version.length <= 48 &&
    VERSION.test(version) && (engine === 'dsh' || !version.includes('-'));
}
function assertVersion(engine, version) {
  if (!validVersion(engine, version)) throw Error('RUNTIME_VERSION_INVALID');
}
function engineRoot(root, engine) {
  if (typeof engine !== 'string' || !Object.hasOwn(packages, engine)) throw Error('RUNTIME_ENGINE_INVALID');
  return join(resolve(root), '.runtime', 'managed', engine);
}
async function regular(path) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || !info.size || relative(path, await realpath(path))) throw Error('RUNTIME_FILE_INVALID');
}
async function directory(path) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || relative(path, await realpath(path))) throw Error('RUNTIME_DIRECTORY_INVALID');
}
async function atomicJson(path, data) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, JSON.stringify(data) + '\n', { flag: 'wx' });
    await rename(tmp, path);
  } finally { await rm(tmp, { force: true }); }
}
function npmPath() {
  const path = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (!existsSync(path)) throw Error('RUNTIME_NPM_MISSING');
  return path;
}
async function npm(root, args, timeout = 120000) {
  const cache = join(resolve(root), '.npm-cache');
  return exec(process.execPath, [npmPath(), ...args, '--cache', cache, '--registry=' + REGISTRY,
    '--fetch-retries=1', '--fetch-timeout=60000'], {
    cwd: resolve(root), windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024,
  });
}

export async function latestRuntime(root, engine, runNpm = npm) {
  engineRoot(root, engine);
  const { stdout } = await runNpm(root, ['view', packages[engine] + '@latest', 'version', '--json']);
  const version = JSON.parse(stdout);
  assertVersion(engine, version);
  return version;
}

// The native release layout is not flattened. Codex locates companion helpers
// relative to the vendor package; DSH loads its shipped Web profile from npm.
export async function installedRuntime(root, engine, version, { ready = true } = {}) {
  assertVersion(engine, version);
  const base = engineRoot(root, engine);
  const dir = join(base, version);
  await directory(base); await directory(dir);
  const manifest = join(dir, 'node_modules', ...packages[engine].split('/'), 'package.json');
  await regular(manifest);
  const pkg = await json(manifest);
  if (pkg.name !== packages[engine] || pkg.version !== version) throw Error('RUNTIME_PACKAGE_MISMATCH');
  if (ready) {
    const marker = join(dir, READY);
    await regular(marker);
    const data = await json(marker);
    if (data.engine !== engine || data.version !== version) throw Error('RUNTIME_NOT_READY');
  }
  if (engine === 'dsh') {
    const bin = join(dirname(manifest), 'lib', 'bin.js');
    await regular(bin);
    // --version only loads the CLI. Check the actual Web profile and its
    // browser entry as well, including installations with nested dependencies.
    let parent = dirname(manifest);
    for (const [name, files] of [
      ['dsh-web-app', ['lib/index.js', 'lib/startup.js', 'cordis.patch.yml']],
      ['dsh-web-frontend', ['dist/index.html']],
    ]) {
      const nested = join(parent, 'node_modules', '@deepseek-ai', name);
      parent = existsSync(nested) ? nested : join(dir, 'node_modules', '@deepseek-ai', name);
      const manifestPath = join(parent, 'package.json');
      await regular(manifestPath);
      const companion = await json(manifestPath);
      if (companion.name !== '@deepseek-ai/' + name || companion.version !== version) throw Error('RUNTIME_PACKAGE_MISMATCH');
      for (const file of files) await regular(join(parent, file));
    }
    return { engine, version, directory: dir, executable: process.execPath, args: [bin] };
  }
  const platform = process.arch === 'arm64' ? 'arm64' : 'x64';
  const target = platform === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  const platformPkg = '@openai/codex-win32-' + platform;
  const relative = [...platformPkg.split('/'), 'vendor', target];
  const vendors = [join(dir, 'node_modules', ...relative), join(dirname(manifest), 'node_modules', ...relative)];
  let vendor;
  for (const candidate of vendors) {
    if (existsSync(join(candidate, 'codex-package.json'))) { vendor = candidate; break; }
  }
  if (!vendor) throw Error('RUNTIME_CODEX_LAYOUT');
  const files = ['codex-package.json', 'bin/codex.exe', 'bin/codex-code-mode-host.exe',
    'codex-path/rg.exe', 'codex-resources/codex-command-runner.exe', 'codex-resources/codex-windows-sandbox-setup.exe'];
  const metadata = join(vendor, 'codex-package.json');
  await regular(metadata);
  const meta = await json(metadata);
  if (meta.layoutVersion !== 1 || meta.version !== version || meta.target !== target || meta.variant !== 'codex' ||
      meta.entrypoint !== 'bin/codex.exe' || meta.resourcesDir !== 'codex-resources' || meta.pathDir !== 'codex-path') {
    throw Error('RUNTIME_CODEX_LAYOUT');
  }
  if (Object.hasOwn(meta, 'execServer')) files.push('bin/codex-exec-server.exe');
  for (const file of files) await regular(join(vendor, file));
  return { engine, version, directory: dir, executable: join(vendor, 'bin', 'codex.exe'), args: [],
    pathPrefix: join(vendor, 'codex-path') };
}

async function withLock(root, engine, fn) {
  const base = engineRoot(root, engine);
  for (const parent of [dirname(dirname(base)), dirname(base), base]) {
    await mkdir(parent, { recursive: true });
    await directory(parent);
  }
  const path = join(base, '.operation.lock');
  const lease = await open(path, 'wx').catch(e => {
    if (e.code === 'EEXIST') throw Error('RUNTIME_BUSY');
    throw e;
  });
  try { await lease.writeFile(String(process.pid)); return await fn(base); }
  finally { await lease.close(); await rm(path, { force: true }); }
}

export async function stageRuntime(root, engine, version, { runNpm = npm, probe = exec } = {}) {
  assertVersion(engine, version);
  return withLock(root, engine, async base => {
    const dir = join(base, version);
    if (existsSync(dir)) {
      await directory(dir);
      // Even a damaged directory may belong to a running process. Only
      // remove directories created by this invocation, on its own failure.
      if (!existsSync(join(dir, READY))) throw Error('RUNTIME_NOT_READY');
      return installedRuntime(root, engine, version);
    }
    await mkdir(dir);
    try {
      await writeFile(join(dir, 'package.json'), JSON.stringify({ private: true }), { flag: 'wx' });
      await runNpm(root, ['install', '--prefix', dir, '--no-audit', '--no-fund', '--save-exact',
        '--prefer-offline', '--include=optional', packages[engine] + '@' + version], 30 * 60 * 1000);
      const runtime = await installedRuntime(root, engine, version, { ready: false });
      const env = { ...process.env };
      // A version probe must not open the live profile.
      const probeHome = await mkdtemp(join(base, '.probe-'));
      env.CODEX_HOME = join(probeHome, 'codex');
      env.DSH_HOME = join(probeHome, 'dsh');
      env.DSH_AGENTS_HOME = join(env.DSH_HOME, 'agents');
      try {
        const { stdout } = await probe(runtime.executable, [...runtime.args, '--version'], {
          cwd: dir, windowsHide: true, timeout: 30000, env,
        });
        if (!stdout.trim().split(/\s+/).includes(version)) throw Error('RUNTIME_VERSION_MISMATCH');
      } finally { await rm(probeHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); }
      await writeFile(join(dir, READY), JSON.stringify({ engine, version }), { flag: 'wx' });
      return runtime;
    } catch (error) {
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => {});
      throw error;
    }
  });
}

export async function selectedRuntime(root, engine) {
  const file = join(engineRoot(root, engine), 'active.json');
  if (!existsSync(file)) throw Error('RUNTIME_NOT_SELECTED');
  await regular(file);
  const value = await json(file);
  return installedRuntime(root, engine, value.version);
}
export async function selectRuntimeVersion(root, engine, version, expected) {
  return withLock(root, engine, async base => {
    const runtime = await installedRuntime(root, engine, version);
    const file = join(base, 'active.json');
    if (existsSync(file)) await regular(file);
    const old = existsSync(file) ? await json(file) : null;
    if (expected !== undefined && (old?.version ?? null) !== expected && old?.version !== version) {
      throw Error('RUNTIME_SELECTION_CHANGED');
    }
    if (old?.version !== version) await atomicJson(file, { version, previous: old?.version ?? null });
    return runtime;
  });
}
export async function rollbackRuntime(root, engine, failed) {
  return withLock(root, engine, async base => {
    const file = join(base, 'active.json');
    const value = await json(file);
    if (value.version !== failed || !value.previous) throw Error('RUNTIME_ROLLBACK_UNAVAILABLE');
    const runtime = await installedRuntime(root, engine, value.previous);
    await atomicJson(file, { version: runtime.version, previous: null });
    return runtime;
  });
}

export async function ensureRuntime(root, engine) {
  try { return await selectedRuntime(root, engine); }
  catch (error) { if (error.message !== 'RUNTIME_NOT_SELECTED') throw error; }
  const runtime = await stageRuntime(root, engine, await latestRuntime(root, engine));
  return selectRuntimeVersion(root, engine, runtime.version, null);
}

export async function runtimeInfo(root, engine, { check = false, runNpm = npm } = {}) {
  const base = engineRoot(root, engine);
  const active = existsSync(join(base, 'active.json')) ? (await selectedRuntime(root, engine)).version : null;
  const available = check ? await latestRuntime(root, engine, runNpm) : null;
  return { engine, active, available, updateAvailable: available !== null && available !== active,
    busy: existsSync(join(base, '.operation.lock')) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [action, engine, version] = process.argv.slice(2);
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    let result;
    if (action === 'status' || action === 'check') result = await runtimeInfo(root, engine, { check: action === 'check' });
    else if (action === 'stage') result = await stageRuntime(root, engine, version ?? await latestRuntime(root, engine));
    else if (action === 'select') result = await selectRuntimeVersion(root, engine, version);
    else if (action === 'resolve') result = await selectedRuntime(root, engine);
    else if (action === 'ensure') result = await ensureRuntime(root, engine);
    else if (action === 'rollback') result = await rollbackRuntime(root, engine, version);
    else throw Error('RUNTIME_ACTION_INVALID');
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(/^RUNTIME_[A-Z_]+$/.test(error.message) ? error.message : 'RUNTIME_OPERATION_FAILED');
    process.exitCode = 1;
  }
}
