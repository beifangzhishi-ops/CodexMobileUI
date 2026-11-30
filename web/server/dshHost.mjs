import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, constants } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, lstat, writeFile, readFile, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const CLI = ['resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js'];
const EXE = 'DeepSeek Harness.exe';
const REQUIRED = [EXE, 'resources/app.asar', 'resources/app.asar.unpacked', 'resources/runtime/primary-runtime/runtime.json', 'resources/runtime/cli/bin/dsh.cmd'];
const SHA = /^[a-f0-9]{64}$/;
const MAX_FRAME = 16 * 1024 * 1024;
const SEARCH_PATCH = fileURLToPath(new URL('./dsh-search.patch.yml', import.meta.url));

/** Immutable complete Desktop carrier. Parallel file reads retain the exact
 * sorted fingerprint format, with bounded memory and no installed-file edits. */
export async function fingerprintDsh(root) {
  const entries=[];
  const walk=async(directory,prefix='')=>{
    for(const entry of (await readdir(directory,{withFileTypes:true})).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0)){
      const path=join(directory,entry.name),rel=prefix+entry.name;
      if(entry.isSymbolicLink())throw Error('DSH_RUNTIME_LINK');
      if(entry.isDirectory()){entries.push({rel});await walk(path,rel+'/');}
      else if(entry.isFile())entries.push({rel,path});
      else throw Error('DSH_RUNTIME_SPECIAL_FILE');
    }
  };
  for(const required of REQUIRED){
    const stat=await lstat(join(root,required));
    if(stat.isSymbolicLink()||(!stat.isDirectory()&&(!stat.isFile()||!stat.size)))throw Error('DSH_RUNTIME_INCOMPLETE');
  }
  await walk(root);
  let index=0;
  const worker=async()=>{
    while(index<entries.length){
      const entry=entries[index++];
      if(!entry.path)continue;
      const stat=await lstat(entry.path);
      if(!stat.isFile()||stat.isSymbolicLink())throw Error('DSH_RUNTIME_CHANGED');
      const file=createHash('sha256');
      if(stat.size<=1024*1024)file.update(await readFile(entry.path));
      else for await(const chunk of createReadStream(entry.path,{highWaterMark:1024*1024}))file.update(chunk);
      entry.digest=file.digest('hex');
    }
  };
  const results=await Promise.allSettled(Array.from({length:12},worker));
  const failed=results.find(r=>r.status==='rejected');
  if(failed)throw failed.reason;
  const hash=createHash('sha256');
  for(const entry of entries)hash.update(entry.path?'file:'+entry.rel+'\0'+entry.digest+'\0':'directory:'+entry.rel+'\0');
  return hash.digest('hex');
}

async function copyDshTree(source,target){
  const files=[];
  const walk=async(from,to)=>{
    await mkdir(to);
    for(const entry of await readdir(from,{withFileTypes:true})){
      const src=join(from,entry.name),dest=join(to,entry.name);
      if(entry.isSymbolicLink())throw Error('DSH_RUNTIME_LINK');
      if(entry.isDirectory())await walk(src,dest);
      else if(entry.isFile())files.push({src,dest});
      else throw Error('DSH_RUNTIME_SPECIAL_FILE');
    }
  };
  await walk(source,target);
  let index=0;
  const worker=async()=>{
    while(index<files.length){
      const {src,dest}=files[index++];
      const stat=await lstat(src);
      if(!stat.isFile()||stat.isSymbolicLink())throw Error('DSH_RUNTIME_CHANGED');
      await copyFile(src,dest,constants.COPYFILE_EXCL);
    }
  };
  const results=await Promise.allSettled(Array.from({length:12},worker));
  const failed=results.find(r=>r.status==='rejected');
  if(failed)throw failed.reason;
}

export async function prepareDshRuntime(source,store,progress=()=>{}){
  const phase=async(name,action)=>{
    const start=performance.now();
    progress({phase:name,status:'start'});
    try{const result=await action();progress({phase:name,status:'done',ms:Math.round(performance.now()-start)});return result;}
    catch(error){progress({phase:name,status:'failed',ms:Math.round(performance.now()-start)});throw error;}
  };
  const fingerprint=await phase('source fingerprint',()=>fingerprintDsh(source));
  await mkdir(store,{recursive:true});
  const target=join(store,fingerprint);
  let existing=false;
  try{await lstat(target);existing=true;}catch(error){if(error.code!=='ENOENT')throw error;}
  if(existing){
    if(await phase('existing snapshot verification',()=>fingerprintDsh(target))!==fingerprint)throw Error('DSH_RUNTIME_INTEGRITY');
    return {directory:target,fingerprint};
  }
  const stage=await mkdtemp(join(store,'.stage-'));
  try{
    const payload=join(stage,'payload');
    await phase('file copy',()=>copyDshTree(source,payload));
    if(await phase('copied snapshot verification',()=>fingerprintDsh(payload))!==fingerprint)throw Error('DSH_RUNTIME_CHANGED');
    if(await phase('source recheck',()=>fingerprintDsh(source))!==fingerprint)throw Error('DSH_RUNTIME_CHANGED');
    await rename(payload,target);
    return {directory:target,fingerprint};
  }finally{await rm(stage,{recursive:true,force:true});}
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

/** Keep the verified current carrier and one rollback snapshot. Never touch
 * the installation, Home, staging directories, or any non-fingerprint entry. */
export async function pruneDshRuntimes(store,active) {
  if(!SHA.test(active))throw Error('DSH_RUNTIME_FINGERPRINT');
  const stat=await lstat(store);
  if(!stat.isDirectory()||stat.isSymbolicLink())throw Error('DSH_RUNTIME_STORE');
  const current=await lstat(join(store,active));
  if(!current.isDirectory()||current.isSymbolicLink())throw Error('DSH_RUNTIME_INTEGRITY');
  const candidates=[];
  for(const entry of await readdir(store,{withFileTypes:true})){
    if(!SHA.test(entry.name)||entry.name===active||!entry.isDirectory()||entry.isSymbolicLink())continue;
    const path=join(store,entry.name),info=await lstat(path);
    if(!info.isDirectory()||info.isSymbolicLink())continue;
    candidates.push({name:entry.name,path,at:info.mtimeMs});
  }
  candidates.sort((a,b)=>b.at-a.at||a.name.localeCompare(b.name));
  const removed=[];
  for(const entry of candidates.slice(1)){
    try{const info=await lstat(entry.path);if(info.isDirectory()&&!info.isSymbolicLink()){await rm(entry.path,{recursive:true,force:true});removed.push(entry.name);}}catch{/* Locked runtimes remain for the next safe start. */}
  }
  return removed;
}

/** One private host process per Web Bridge, never one per browser. */
export class DshHost {
  #boot = null;
  #child = null;
  #endpoint = null;
  #lease = null;
  #releasing = null;
  #stopping = false;
  constructor({ root = process.cwd(), local = process.env.LOCALAPPDATA, prepare = prepareDshRuntime, spawnProcess = spawn, openBrowser = false, progress = () => {} } = {}) {
    if (!local) throw Error('DSH_LOCALAPPDATA_MISSING');
    this.root = resolve(root);
    this.source = join(local, 'Programs', 'DeepSeek Harness');
    this.home = join(local, 'CodexMobileUI', 'DshHome');
    this.store = join(this.root, '.runtime', 'dsh');
    this.lock = join(this.root, '.state', 'dsh-host.lock');
    this.prepare = prepare;
    this.spawnProcess = spawnProcess;
    this.openBrowser = openBrowser;
    this.progress = progress;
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
    this.#boot = this.#start().finally(() => { this.#boot = null; });
    return this.#boot;
  }
  async #start() {
    await this.#releasing;
    await this.#acquire();
    try {
      const { directory, fingerprint } = await this.prepare(this.source, this.store, this.progress);
      if (this.#stopping) throw Error('DSH_HOST_STOPPING');
      await mkdir(this.home, { recursive: true });
      const stat = await lstat(this.home);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('DSH_HOME_INVALID');
      const agents = join(this.home, 'agents');
      await mkdir(agents, { recursive: true });
      if ((await lstat(agents)).isSymbolicLink()) throw Error('DSH_HOME_INVALID');
      const child = this.spawnProcess(join(directory, EXE), [
        '--expose-internals', join(directory, ...CLI), '--profile', 'web', '--patch', SEARCH_PATCH,
        '--host', '127.0.0.1', '--port', '0', ...(this.openBrowser ? [] : ['--no-open']),
      ], {
        cwd: this.root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: this.home, DSH_AGENTS_HOME: agents },
      });
      this.#child = child;
      child.stderr.resume();
      child.once('exit', () => {
        if (this.#child === child) {
          this.#child = null; this.#endpoint = null;
          // During startup the catch path retains the lease through pruning.
          if(!this.#boot)void this.#release().catch(()=>{});
        }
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
      // A process may exit while ownership metadata is still being written.
      void boot.catch(()=>{});
      // Persist ownership, never the launch token or a raw diagnostic stream.
      if (child.pid) await writeFile(this.lock, JSON.stringify({ owner: process.pid, pid: child.pid }));
      const endpoint = await boot;
      const response = await fetch(endpoint.base + '/', { signal: AbortSignal.timeout(5000), redirect: 'manual' });
      if (response.status !== 401) throw Error('DSH_HOST_AUTH_NOT_ENFORCED');
      if(this.#child!==child||child.exitCode!==null||child.killed)throw Error('DSH_HOST_EXITED');
      if(fingerprint&&resolve(directory)===resolve(this.store,fingerprint))
        await pruneDshRuntimes(this.store,fingerprint).catch(()=>{});
      if(this.#child!==child||child.exitCode!==null||child.killed)throw Error('DSH_HOST_EXITED');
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

