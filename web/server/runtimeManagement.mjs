import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';

export function validRuntimeRequest(value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === 'action,engine' &&
    ['codex', 'dsh'].includes(value.engine) &&
    ['status', 'check', 'install'].includes(value.action);
}

// The UI may request the latest release only. Rolling back is an explicit
// local maintenance operation, even if a registry tag moves backwards.
export function newerRuntime(candidate, selected) {
  if (!candidate || candidate === selected) return false;
  if (!selected) return true;
  const parts = v => v.split(/\.|-rc\./).map(Number);
  const a = parts(candidate), b = parts(selected);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return (a[3] ?? Infinity) > (b[3] ?? Infinity);
}

/** One check and one installer per host and engine. Only the host chooses
 * package names, versions, command arguments and installation directories. */
export class RuntimeManagement {
  constructor(root, { runningVersion = async () => null, manager = null } = {}) {
    this.root = resolve(root);
    this.runningVersion = runningVersion;
    this.manager = manager;
    this.jobs = new Map();
    this.checks = new Map();
    this.available = new Map();
    this.errors = new Map();
  }
  async api() {
    return this.manager ??= await import(pathToFileURL(join(this.root, 'scripts', 'managed-runtime.mjs')).href);
  }
  async status(engine) {
    const manager = await this.api();
    const [info, running] = await Promise.all([manager.runtimeInfo(this.root, engine), this.runningVersion(engine)]);
    const available = this.available.get(engine) ?? null;
    return { engine, selected: info.active, running, available,
      updateAvailable: newerRuntime(available, info.active),
      installing: this.jobs.has(engine) || info.busy, error: this.errors.get(engine) ?? null };
  }
  async request(value) {
    if (!validRuntimeRequest(value)) throw Error('RUNTIME_REQUEST_INVALID');
    const { engine, action } = value;
    const manager = await this.api();
    if (this.jobs.has(engine) || action === 'status') return this.status(engine);
    if (action === 'check') {
      if (!this.checks.has(engine)) {
        this.available.delete(engine);
        this.errors.delete(engine);
        const check = Promise.resolve().then(() => manager.latestRuntime(this.root, engine))
          .then(version => this.available.set(engine, version))
          .catch(() => this.errors.set(engine, 'RUNTIME_CHECK_FAILED'))
          .finally(() => this.checks.delete(engine));
        this.checks.set(engine, check);
      }
      await this.checks.get(engine);
    } else {
      const version = this.available.get(engine);
      if (!version) throw Error('RUNTIME_CHECK_REQUIRED');
      this.errors.delete(engine);
      const job = Promise.resolve().then(async () => {
        const { active } = await manager.runtimeInfo(this.root, engine);
        if (!newerRuntime(version, active)) return;
        await manager.stageRuntime(this.root, engine, version);
        await manager.selectRuntimeVersion(this.root, engine, version, active);
      }).catch(error => {
        this.errors.set(engine, /^RUNTIME_[A-Z_]+$/.test(error?.message) ? error.message : 'RUNTIME_INSTALL_FAILED');
      }).finally(() => this.jobs.delete(engine));
      this.jobs.set(engine, job);
    }
    return this.status(engine);
  }
}

// Read the actual running build from native initialize, independently of the
// next-launch selection. Do not return a process path or a full user agent.
export function codexRunningVersion() {
  return new Promise(done => {
    const ws = new WebSocket('ws://127.0.0.1:45891', {
      handshakeTimeout: 2500, maxPayload: 128 * 1024, perMessageDeflate: false,
    });
    let finished = false;
    function finish(version = null) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      ws.terminate();
      done(version);
    }
    const timer = setTimeout(() => finish(), 3500);
    ws.once('error', () => finish());
    ws.once('close', () => finish());
    ws.once('open', () => ws.send(JSON.stringify({ id: 1, method: 'initialize', params: {
      clientInfo: { name: 'codex_multi_host_web', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    } })));
    ws.on('message', bytes => {
      let frame;
      try { frame = JSON.parse(String(bytes)); } catch { return finish(); }
      if (frame?.id !== 1 || frame.method) return;
      const version = /^[\w.-]+\/(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\s|$)/.exec(frame.result?.userAgent ?? '')?.[1];
      finish(version);
    });
  });
}
