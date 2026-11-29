import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, mkdir, mkdtemp, readdir, rename, rm, lstat, writeFile, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const CLI = ['resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js'];
const EXE = 'DeepSeek Harness.exe';
const REQUIRED = [EXE, 'resources/app.asar', 'resources/app.asar.unpacked', 'resources/runtime/primary-runtime/runtime.json', 'resources/runtime/cli/bin/dsh.cmd'];
const SHA = /^[a-f0-9]{64}$/;
const MAX_FRAME = 16 * 1024 * 1024;
const SEARCH_PATCH = fileURLToPath(new URL('./dsh-search.patch.yml', import.meta.url));

/** Immutable, complete Desktop carrier. Never extract or edit the installed ASAR. */
export async function fingerprintDsh(root) {
  const hash = createHash('sha256');
  const walk = async (directory, prefix = '') => {
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a,b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const path = join(directory, entry.name), rel = prefix + entry.name;
      if (entry.isSymbolicLink()) throw Error('DSH_RUNTIME_LINK');
      if (entry.isDirectory()) { hash.update('directory:' + rel + '\0'); await walk(path, rel + '/'); }
      else if (entry.isFile()) {
        const file = createHash('sha256');
        for await (const chunk of createReadStream(path)) file.update(chunk);
        hash.update('file:' + rel + '\0' + file.digest('hex') + '\0');
      } else throw Error('DSH_RUNTIME_SPECIAL_FILE');
    }
  };
  for (const required of REQUIRED) {
    const stat = await lstat(join(root, required));
    if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || !stat.size))) throw Error('DSH_RUNTIME_INCOMPLETE');
  }
  await walk(root);
  return hash.digest('hex');
}

export async function prepareDshRuntime(source, store) {
  const fingerprint = await fingerprintDsh(source);
  await mkdir(store, { recursive: true });
  const target = join(store, fingerprint);
  try {
    if (await fingerprintDsh(target) !== fingerprint) throw Error('DSH_RUNTIME_INTEGRITY');
    return { directory: target, fingerprint };
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const stage = await mkdtemp(join(store, '.stage-'));
  try {
    const payload = join(stage, 'payload');
    await cp(source, payload, { recursive: true, force: false, errorOnExist: true });
    if (await fingerprintDsh(payload) !== fingerprint || await fingerprintDsh(source) !== fingerprint)
      throw Error('DSH_RUNTIME_CHANGED');
    await rename(payload, target);
    return { directory: target, fingerprint };
  } finally { await rm(stage, { recursive: true, force: true }); }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code !== 'ESRCH'; }
}

/** One private host process per Web Bridge, never one per browser. */
export class DshHost {
  #boot = null;
  #child = null;
  #endpoint = null;
  #lease = null;
  #stopping = false;
  constructor({ root = process.cwd(), local = process.env.LOCALAPPDATA, prepare = prepareDshRuntime, spawnProcess = spawn } = {}) {
    if (!local) throw Error('DSH_LOCALAPPDATA_MISSING');
    this.root = resolve(root);
    this.source = join(local, 'Programs', 'DeepSeek Harness');
    this.home = join(local, 'CodexMobileUI', 'DshHome');
    this.store = join(this.root, '.runtime', 'dsh');
    this.lock = join(this.root, '.state', 'dsh-host.lock');
    this.prepare = prepare;
    this.spawnProcess = spawnProcess;
  }
  async #acquire() {
    await mkdir(join(this.root, '.state'), { recursive: true });
    // Fail closed on a stale or malformed lease. Never adopt/kill an unknown
    // process or start a second writer of the dedicated home.
    const lease = await open(this.lock, 'wx').catch(e => { if (e.code === 'EEXIST') throw Error('DSH_HOST_LEASE_EXISTS'); throw e; });
    this.#lease = lease;
    await lease.writeFile(JSON.stringify({ owner: process.pid }));
  }
  async #release() {
    if (!this.#lease) return;
    const lease = this.#lease; this.#lease = null;
    await lease.close();
    await rm(this.lock, { force: true });
  }
  async start() {
    if (this.#stopping) throw Error('DSH_HOST_STOPPING');
    if (this.#endpoint && this.#child?.exitCode === null && !this.#child.killed) return this.#endpoint;
    if (this.#boot) return this.#boot;
    this.#boot = this.#start().finally(() => { this.#boot = null; });
    return this.#boot;
  }
  async #start() {
    await this.#acquire();
    try {
      const { directory } = await this.prepare(this.source, this.store);
      if (this.#stopping) throw Error('DSH_HOST_STOPPING');
      await mkdir(this.home, { recursive: true });
      const stat = await lstat(this.home);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('DSH_HOME_INVALID');
      const agents = join(this.home, 'agents');
      await mkdir(agents, { recursive: true });
      if ((await lstat(agents)).isSymbolicLink()) throw Error('DSH_HOME_INVALID');
      const child = this.spawnProcess(join(directory, EXE), [
        '--expose-internals', join(directory, ...CLI), '--profile', 'web', '--patch', SEARCH_PATCH,
        '--host', '127.0.0.1', '--port', '0', '--no-open',
      ], {
        cwd: this.root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: this.home, DSH_AGENTS_HOME: agents },
      });
      this.#child = child;
      child.stderr.resume();
      child.once('exit', () => {
        if (this.#child === child) { this.#child = null; this.#endpoint = null; void this.#release().catch(() => {}); }
      });
      const boot = new Promise((resolvePromise, reject) => {
        let buffer = '';
        const timer = setTimeout(() => done(Error('DSH_HOST_START_TIMEOUT')), 45_000);
        const onError = () => done(Error('DSH_HOST_START_FAILED'));
        const onData = chunk => {
          buffer = (buffer + chunk.toString('utf8')).slice(-16384);
          const match = /dsh web: (http:\/\/127\.0\.0\.1:\d+)\/\?token=([A-Za-z0-9_-]+)\s/.exec(buffer);
          if (match) done(null, { base: match[1], token: match[2] });
        };
        const done = (error, result) => {
          clearTimeout(timer);
          child.stdout.off('data', onData);
          child.off('exit', onError); child.off('error', onError);
          child.stdout.resume();
          if (error) reject(error); else resolvePromise(result);
        };
        child.stdout.on('data', onData); child.once('exit', onError); child.once('error', onError);
      });
      // Persist ownership, never the launch token or a raw diagnostic stream.
      if (child.pid) await writeFile(this.lock, JSON.stringify({ owner: process.pid, pid: child.pid }));
      const endpoint = await boot;
      const response = await fetch(endpoint.base + '/', { signal: AbortSignal.timeout(5000), redirect: 'manual' });
      if (response.status !== 401) throw Error('DSH_HOST_AUTH_NOT_ENFORCED');
      this.#endpoint = endpoint;
      return endpoint;
    } catch (error) {
      const child = this.#child;
      if (child?.pid && alive(child.pid)) child.kill();
      else await this.#release();
      throw error;
    }
  }
  async connect(interactions = 'answer') {
    const endpoint = await this.start();
    return DshPeer.connect(endpoint, interactions);
  }
  async stop() {
    this.#stopping = true;
    await this.#boot?.catch(() => {});
    const child = this.#child;
    if (child && child.exitCode === null && !child.killed) {
      await new Promise(resolvePromise => {
        const timer = setTimeout(resolvePromise, 5000);
        child.once('exit', () => { clearTimeout(timer); resolvePromise(); });
        child.kill();
      });
    }
    if (!child?.pid || !alive(child.pid)) await this.#release();
  }
}

/** Typert native HTTP unary + multiplexed WS streams, server-side cookie only. */
export class DshPeer {
  #closed = false;
  #streams = new Map();
  constructor(base, cookie, socket) {
    this.base = base; this.cookie = cookie; this.socket = socket;
    socket.on('message', (bytes, binary) => {
      if (binary || bytes.length > MAX_FRAME) return this.close();
      let frame;
      try { frame = JSON.parse(bytes.toString()); } catch { return this.close(); }
      const stream = this.#streams.get(frame?.streamId);
      if (!stream) return;
      if (frame.type === 'item') {
        try { stream.onItem(frame.value); } catch { stream.cancel(); }
      } else if (frame.type === 'end' || frame.type === 'error') {
        this.#streams.delete(frame.streamId);
        stream.onEnd(frame.type === 'error' ? Error(frame.error?.code || 'DSH_STREAM_FAILED') : null);
      }
    });
    const disconnected = () => {
      this.#closed = true;
      for (const stream of this.#streams.values()) stream.onEnd(Error('DSH_PEER_DISCONNECTED'));
      this.#streams.clear();
    };
    socket.on('close', disconnected); socket.on('error', () => this.close());
  }
  static async connect({ base, token }, interactions) {
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || !['answer','none'].includes(interactions)) throw Error('DSH_PEER_INVALID');
    const login = await fetch(base + '/connect?interactions=' + interactions + '&token=' + encodeURIComponent(token), {
      redirect: 'manual', headers: { origin: base }, signal: AbortSignal.timeout(8000),
    });
    const cookie = login.headers.get('set-cookie')?.split(';')[0];
    if (login.status !== 302 || !cookie) throw Error('DSH_PEER_AUTH_FAILED');
    const socket = new WebSocket(base.replace('http:', 'ws:') + '/api/remote.mux', {
      headers: { origin: base, cookie }, handshakeTimeout: 8000, maxPayload: MAX_FRAME, perMessageDeflate: false,
    });
    await new Promise((resolvePromise, reject) => { socket.once('open', resolvePromise); socket.once('error', reject); });
    return new DshPeer(base, cookie, socket);
  }
  async call(method, args = {}, { signal, timeout = 30_000 } = {}) {
    if (this.#closed || !/^[A-Za-z$][\w$-]*(\/[\w$-]+)*$/.test(method)) throw Error('DSH_PEER_UNAVAILABLE');
    const rpcId = randomUUID();
    const response = await fetch(this.base + '/api/' + method, {
      method: 'POST', headers: { origin: this.base, cookie: this.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args } }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
    });
    if (!response.ok) throw Error('DSH_HTTP_' + response.status);
    if (!response.headers.get('content-type')?.includes('application/json')) throw Error('DSH_RESPONSE_TYPE');
    const reply = await response.json();
    if (reply?.type !== 'server-response' || reply.rpcId !== rpcId) throw Error('DSH_RPC_CORRELATION');
    if (reply.result?.ok !== true) throw Error(reply.result?.error?.code || 'DSH_RPC_FAILED');
    return reply.result.value;
  }
  stream(endpoint, args, onItem, onEnd = () => {}) {
    if (this.#closed || this.socket.readyState !== WebSocket.OPEN || this.#streams.size >= 64) throw Error('DSH_STREAM_UNAVAILABLE');
    const streamId = randomUUID();
    const cancel = () => {
      if (!this.#streams.delete(streamId)) return;
      if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ type: 'cancel', streamId }));
    };
    this.#streams.set(streamId, { onItem, onEnd, cancel });
    this.socket.send(JSON.stringify({ type: 'open', streamId, endpoint, payload: { args } }));
    return cancel;
  }
  first(endpoint, args = {}, timeout = 15_000) {
    return new Promise((resolvePromise, reject) => {
      let cancel = () => {};
      const timer = setTimeout(() => { cancel(); reject(Error('DSH_STREAM_TIMEOUT')); }, timeout);
      try {
        cancel = this.stream(endpoint, args, value => {
          clearTimeout(timer); cancel(); resolvePromise(value);
        }, error => { clearTimeout(timer); reject(error || Error('DSH_STREAM_EMPTY')); });
      } catch (error) { clearTimeout(timer); reject(error); }
    });
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.socket.close();
  }
}

