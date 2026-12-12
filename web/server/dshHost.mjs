import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, lstat, writeFile, readFile, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';

const MAX_FRAME = 16 * 1024 * 1024;
const SEARCH_PATCH = fileURLToPath(new URL('./dsh-search.patch.yml', import.meta.url));

async function prepareDsh(root) {
  const { ensureRuntime } = await import(pathToFileURL(join(root, 'scripts', 'managed-runtime.mjs')).href);
  return ensureRuntime(root, 'dsh');
}

// The CLI prints the endpoint before it finishes loading the Web profile.
// Only an unauthenticated GET can be repeated here. A different HTTP status
// must fail immediately, before sending the one-time launch credential.
export async function waitForDshAuth(base, signal, request = fetch) {
  while (true) {
    signal.throwIfAborted();
    try {
      const response = await request(base + '/', {
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), redirect: 'manual',
      });
      await response.body?.cancel();
      if (response.status !== 401) throw Error('DSH_HOST_AUTH_NOT_ENFORCED');
      return;
    } catch (error) {
      signal.throwIfAborted();
      if (error.name !== 'TimeoutError' && !['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET'].includes(error.cause?.code)) throw error;
      await new Promise(resolve => setTimeout(resolve, 300));
    }
  }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e.code !== 'ESRCH'; }
}

/** Only a known, completely dead owner/child pair permits automatic recovery.
 * A crash between spawning and recording the child PID is intentionally ambiguous. */
export function canRecoverDshLease(value,isAlive=alive) {
  return Number.isSafeInteger(value?.owner)&&value.owner>0&&Number.isSafeInteger(value?.pid)&&value.pid>0&&
    value.pid!==value.owner&&!isAlive(value.owner)&&!isAlive(value.pid);
}

/** One private host process per Web Bridge, never one per browser. */
export class DshHost {
  #boot = null;
  #child = null;
  #endpoint = null;
  #lease = null;
  #releasing = null;
  #stopping = false;
  #startup = null;
  constructor({ root = process.cwd(), local = process.env.LOCALAPPDATA, prepare = prepareDsh, spawnProcess = spawn, openBrowser = false, progress = () => {}, startupTimeout = 240_000 } = {}) {
    if (!local) throw Error('DSH_LOCALAPPDATA_MISSING');
    this.root = resolve(root);
    this.home = join(local, 'CodexMobileUI', 'DshHome');
    this.store = join(this.root, '.runtime', 'managed', 'dsh');
    this.lock = join(this.root, '.state', 'dsh-host.lock');
    this.prepare = prepare;
    this.spawnProcess = spawnProcess;
    this.openBrowser = openBrowser;
    this.progress = progress; this.startupTimeout = startupTimeout;
  }
  async #acquire() {
    await mkdir(join(this.root, '.state'), { recursive: true });
    // Serialize acquire/recovery. A stale recovery guard fails closed rather
    // than risking a concurrent writer of the dedicated Home.
    const guardPath=this.lock+'.guard';
    const guard=await open(guardPath,'wx').catch(e=>{if(e.code==='EEXIST')throw Error('DSH_HOST_LEASE_GUARD_EXISTS');throw e;});
    try{
      let lease;
      try{lease=await open(this.lock,'wx');}
      catch(e){
        if(e.code!=='EEXIST')throw e;
        const stat=await lstat(this.lock);
        if(!stat.isFile()||stat.isSymbolicLink()||stat.size>4096)throw Error('DSH_HOST_LEASE_EXISTS');
        let old;try{old=JSON.parse(await readFile(this.lock,'utf8'));}catch{throw Error('DSH_HOST_LEASE_EXISTS');}
        if(!canRecoverDshLease(old))throw Error('DSH_HOST_LEASE_EXISTS');
        await rm(this.lock);
        lease=await open(this.lock,'wx');
      }
      this.#lease=lease;
      await lease.writeFile(JSON.stringify({owner:process.pid}));
      await lease.sync();
    }catch(e){if(this.#lease)await this.#release();throw e;}
    finally{await guard.close();await rm(guardPath,{force:true});}
  }
  async #release() {
    if(this.#releasing)return this.#releasing;
    if (!this.#lease) return;
    const lease = this.#lease; this.#lease = null;
    this.#releasing=(async()=>{await lease.close();await rm(this.lock,{force:true});})();
    try{await this.#releasing;}finally{this.#releasing=null;}
  }
  async start() {
    if (this.#stopping) throw Error('DSH_HOST_STOPPING');
    if (this.#endpoint && this.#child?.exitCode === null && !this.#child.killed) return this.#endpoint;
    if (this.#boot) return this.#boot;
    this.#boot = this.#start().finally(() => { this.#boot = null; this.#startup = null; });
    return this.#boot;
  }
  async #start() {
    await this.#releasing;
    await this.#acquire();
    try {
      const { executable, args, version } = await this.prepare(this.root);
      if (this.#stopping) throw Error('DSH_HOST_STOPPING');
      await mkdir(this.home, { recursive: true });
      const stat = await lstat(this.home);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('DSH_HOME_INVALID');
      const agents = join(this.home, 'agents');
      await mkdir(agents, { recursive: true });
      if ((await lstat(agents)).isSymbolicLink()) throw Error('DSH_HOME_INVALID');
      const child = this.spawnProcess(executable, [
        ...args, '--profile', 'web', '--patch', SEARCH_PATCH,
        '--host', '127.0.0.1', '--port', '0', ...(this.openBrowser ? [] : ['--no-open']),
      ], {
        cwd: this.root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, DSH_HOME: this.home, DSH_AGENTS_HOME: agents },
      });
      this.#child = child;
      const startup = this.#startup = new AbortController();
      const signal = AbortSignal.any([startup.signal, AbortSignal.timeout(this.startupTimeout)]);
      // Never print raw output: native startup logs may contain credentials.
      child.stderr.resume();
      this.progress({ phase: 'starting', version });
      child.once('exit', () => {
        startup.abort(Error('DSH_HOST_EXITED'));
        if (this.#child === child) {
          this.#child = null; this.#endpoint = null; this.version = null;
          // During startup the catch path owns lease cleanup.
          if(!this.#boot)void this.#release().catch(()=>{});
        }
      });
      const boot = new Promise((resolvePromise, reject) => {
        let buffer = '';
        const onAbort = () => done(signal.reason);
        const onError = () => done(Error('DSH_HOST_START_FAILED'));
        const onData = chunk => {
          buffer = (buffer + chunk.toString('utf8')).slice(-16384);
          const match = /dsh web: (http:\/\/127\.0\.0\.1:\d+)\/\?token=([A-Za-z0-9_-]+)\s/.exec(buffer);
          if (match) done(null, { base: match[1], token: match[2] });
        };
        const done = (error, result) => {
          signal.removeEventListener('abort', onAbort);
          child.stdout.off('data', onData);
          child.off('error', onError);
          child.stdout.resume();
          if (error) reject(error); else resolvePromise(result);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        child.stdout.on('data', onData); child.once('error', onError);
      });
      // A process may exit while ownership metadata is still being written.
      void boot.catch(()=>{});
      // Persist ownership, never the launch token or a raw diagnostic stream.
      if (child.pid) await writeFile(this.lock, JSON.stringify({ owner: process.pid, pid: child.pid }));
      const endpoint = await boot;
      // The launch line is only endpoint discovery, not the readiness signal.
      await waitForDshAuth(endpoint.base, signal);
      const peer = await DshPeer.connect(endpoint, 'none');
      peer.close();
      signal.throwIfAborted();
      if(this.#child!==child||child.exitCode!==null||child.killed)throw Error('DSH_HOST_EXITED');
      this.version = version;
      this.#endpoint = endpoint;
      this.progress({ phase: 'ready', version });
      return endpoint;
    } catch (error) {
      await this.#stopChild();
      if (error.name === 'TimeoutError') throw Error('DSH_HOST_START_TIMEOUT');
      throw error;
    }
  }
  async connect(interactions = 'answer') {
    const endpoint = await this.start();
    return DshPeer.connect(endpoint, interactions);
  }
  async stop() {
    this.#stopping = true;
    this.#startup?.abort(Error('DSH_HOST_STOPPING'));
    await this.#boot?.catch(() => {});
    await this.#stopChild();
  }
  async #stopChild() {
    const child = this.#child;
    if (child && child.exitCode === null && !child.killed) {
      await new Promise(resolvePromise => {
        const timer = setTimeout(resolvePromise, 5000);
        child.once('exit', () => { clearTimeout(timer); resolvePromise(); });
        child.kill();
      });
    }
    if (!child?.pid || !alive(child.pid)) await this.#release();
    await this.#releasing;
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
