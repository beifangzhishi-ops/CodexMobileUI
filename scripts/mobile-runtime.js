import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const requiredFiles = [
  'codex.exe', 'codex-code-mode-host.exe',
  'codex-command-runner.exe', 'codex-windows-sandbox-setup.exe',
];

export function readRuntime(executable) {
  const directory = path.dirname(executable);
  const missing = requiredFiles.filter((name) => {
    try {
      const file = fs.statSync(path.join(directory, name));
      return !file.isFile() || file.size === 0;
    } catch { return true; }
  });
  if (missing.length) return { executable, missing };

  const names = fs.readdirSync(directory)
    .filter((name) => /^(codex.*\.exe|.*\.dll)$/i.test(name))
    .sort();
  const files = names.map((name) => ({
    name,
    hash: crypto.createHash('sha256').update(fs.readFileSync(path.join(directory, name))).digest('hex'),
  }));
  const fingerprint = crypto.createHash('sha256')
    .update(JSON.stringify(files)).digest('hex');
  return { executable, missing, files, fingerprint, modified: fs.statSync(executable).mtimeMs };
}

export function selectRuntime({ desktop = [] }) {
  const rejected = [];
  const complete = [];
  for (const executable of new Set(desktop)) {
    try {
      const runtime = readRuntime(executable);
      if (!runtime.missing.length) complete.push(runtime);
      else rejected.push({
        executable,
        reason: `缺失或为空：${runtime.missing.join('、')}`,
      });
    } catch (error) {
      rejected.push({ executable, reason: error.message });
    }
  }
  complete.sort((a, b) =>
    b.modified - a.modified || a.executable.localeCompare(b.executable));
  return { selected: complete[0] ?? null, rejected };
}

export function prepareRuntime(selected, root) {
  if (!selected) throw new Error('未发现完整 Codex Desktop 内核，请检查桌面端安装');
  const resolvedRoot = path.resolve(root);
  const destination = path.join(resolvedRoot, selected.fingerprint);
  const executable = path.join(destination, 'codex.exe');
  if (fs.existsSync(destination)) {
    if (readRuntime(executable).fingerprint !== selected.fingerprint) {
      throw new Error(`独立运行时校验失败，保留原目录以免影响正在运行的进程：${destination}`);
    }
    return { ...selected, source: selected.executable, executable };
  }

  fs.mkdirSync(resolvedRoot, { recursive: true });
  const staging = fs.mkdtempSync(path.join(resolvedRoot, '.staging-'));
  try {
    for (const { name } of selected.files) {
      fs.copyFileSync(
        path.join(path.dirname(selected.executable), name),
        path.join(staging, name),
      );
    }
    if (readRuntime(path.join(staging, 'codex.exe')).fingerprint !== selected.fingerprint) {
      throw new Error('复制期间源运行时发生变化，请重新检查 Desktop 内核版本');
    }
    fs.writeFileSync(
      path.join(staging, '来源.json'),
      JSON.stringify({ 来源: selected.executable, 指纹: selected.fingerprint }, null, 2),
    );
    for (let attempt = 0; ; attempt += 1) {
      try {
        fs.renameSync(staging, destination);
        break;
      } catch (error) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 6) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100 * (2 ** attempt));
      }
    }
  } finally {
    if (path.dirname(path.resolve(staging)) !== resolvedRoot) {
      throw new Error('临时目录超出运行时根目录');
    }
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return { ...selected, source: selected.executable, executable };
}

export function runtimeStatus(selected, activeExecutable, root) {
  if (!activeExecutable) return { active: null, updateAvailable: false, managed: false };
  const active = readRuntime(activeExecutable);
  const relative = path.relative(path.resolve(root), path.resolve(activeExecutable));
  const managed = relative !== '' &&
    !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  const integrityError = managed && active.fingerprint &&
    path.basename(path.dirname(activeExecutable)) !== active.fingerprint;
  return {
    active, managed,
    integrityError: Boolean(integrityError),
    updateAvailable: Boolean(selected && active.fingerprint !== selected.fingerprint),
  };
}

const fingerprintDirectory = /^[a-f0-9]{64}$/;
const runtimeFile = /^(codex.*\.exe|.*\.dll)$/i;
const sourceMarker = '来源.json';

// Called only under the App Server launcher mutex after a healthy fresh start.
// Process paths must be a complete snapshot of the Codex executable processes.
export function cleanupRuntimes(root, activeExecutable, runningExecutables) {
  const resolvedRoot = path.resolve(root);
  const result = { removed: 0, retained: 0, failed: 0 };
  const directoryOf = (executable) => {
    const relative = path.relative(resolvedRoot, path.resolve(executable));
    const parts = relative.split(path.sep);
    const name = process.platform === 'win32' ? parts[0].toLowerCase() : parts[0];
    return parts.length === 2 && fingerprintDirectory.test(name) ? name : null;
  };
  if (typeof activeExecutable !== 'string' || !path.isAbsolute(activeExecutable) ||
      path.basename(activeExecutable).toLowerCase() !== 'codex.exe' ||
      !directoryOf(activeExecutable) || !Array.isArray(runningExecutables) ||
      runningExecutables.some((p) => typeof p !== 'string' || !path.isAbsolute(p))) {
    throw new Error('Cannot establish active runtime and process paths');
  }
  // Refuse reparse points at the private runtime boundary.
  for (const directory of [path.dirname(resolvedRoot), resolvedRoot]) {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('Runtime root is not a regular directory');
    }
  }
  const active = directoryOf(activeExecutable);
  if (!runningExecutables.some((p) => directoryOf(p) === active &&
      path.basename(p).toLowerCase() === 'codex.exe')) {
    throw new Error('Active executable is missing from the process snapshot');
  }
  const protectedDirectories = new Set([active, ...runningExecutables.map(directoryOf)]);
  // A missing or linked current copy is not a valid cleanup anchor.
  const activeStat = fs.lstatSync(path.join(resolvedRoot, active));
  const activeExeStat = fs.lstatSync(activeExecutable);
  if (!activeStat.isDirectory() || activeStat.isSymbolicLink() ||
      !activeExeStat.isFile() || activeExeStat.isSymbolicLink()) {
    throw new Error('Active runtime is not a regular copy');
  }
  for (const name of fs.readdirSync(resolvedRoot)) {
    if (!fingerprintDirectory.test(name) || protectedDirectories.has(name)) continue;
    const directory = path.join(resolvedRoot, name);
    try {
      const stat = fs.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        result.retained += 1;
        continue;
      }
      const names = fs.readdirSync(directory);
      // Only remove copies created by prepareRuntime, never unknown files or links.
      if (!names.includes(sourceMarker) || names.some((file) => {
        if (file !== sourceMarker && !runtimeFile.test(file)) return true;
        const item = fs.lstatSync(path.join(directory, file));
        return !item.isFile() || item.isSymbolicLink();
      })) {
        result.retained += 1;
        continue;
      }
      const marker = JSON.parse(fs.readFileSync(path.join(directory, sourceMarker), 'utf8'));
      if (marker.指纹 !== name || typeof marker.来源 !== 'string' || !marker.来源) {
        result.retained += 1;
        continue;
      }
      // Keep the ownership marker until the binaries are removed so a transient
      // sharing violation can be retried on the next successful start.
      for (const file of names) {
        if (file !== sourceMarker) fs.unlinkSync(path.join(directory, file));
      }
      fs.unlinkSync(path.join(directory, sourceMarker));
      fs.rmdirSync(directory);
      result.removed += 1;
    } catch {
      result.failed += 1;
    }
  }
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const request = JSON.parse(fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, ''));
    if (process.argv[2] === 'cleanup') {
      process.stdout.write(JSON.stringify(cleanupRuntimes(
        request.runtimeRoot, request.activeExecutable, request.runningExecutables,
      )));
    } else {
      const result = selectRuntime(request.candidates);
      if (process.argv[2] === 'prepare') {
        result.prepared = prepareRuntime(result.selected, request.runtimeRoot);
      } else if (process.argv[2] === 'inspect') {
        Object.assign(result, runtimeStatus(result.selected, request.activeExecutable, request.runtimeRoot));
      } else {
        throw new Error('运行时检查命令无效');
      }
      process.stdout.write(JSON.stringify(result));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
