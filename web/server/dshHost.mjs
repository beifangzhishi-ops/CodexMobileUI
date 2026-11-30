import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, readdir, rm, lstat, writeFile, readFile, open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const CLI = ['resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js'];
const EXE = 'DeepSeek Harness.exe';
const REQUIRED_FILES = [EXE, 'resources/app.asar', 'resources/runtime/primary-runtime/runtime.json', 'resources/runtime/cli/bin/dsh.cmd'];
const REQUIRED_DIRECTORIES = ['resources/app.asar.unpacked'];
const SNAPSHOT_ID = /^[a-f0-9]{64}$/;
const READY = ".mobileui-ready";
const MAX_FRAME = 16 * 1024 * 1024;
const SEARCH_PATCH = fileURLToPath(new URL('./dsh-search.patch.yml', import.meta.url));

/** Identify the installed build using only key file metadata. No runtime
 * contents are read to calculate or validate the snapshot ID. */
async function carrierMetadata(root) {
  const base=await lstat(root);
  if(!base.isDirectory()||base.isSymbolicLink())throw Error('DSH_RUNTIME_INCOMPLETE');
  const sizes=[];
  const identity=[];
  for(const name of REQUIRED_FILES){
    const st=await lstat(join(root,name));
    if(!st.isFile()||st.isSymbolicLink()||!st.size)throw Error('DSH_RUNTIME_INCOMPLETE');
    sizes.push(st.size);
    identity.push([name,st.size,st.mtimeMs,st.ctimeMs]);
  }
  for(const name of REQUIRED_DIRECTORIES){
    const st=await lstat(join(root,name));
    if(!st.isDirectory()||st.isSymbolicLink())throw Error('DSH_RUNTIME_INCOMPLETE');
  }
  return {sizes,snapshotId:createHash('sha256').update(JSON.stringify(identity)).digest('hex')};
}
async function checkCarrier(target,source){
  const metadata=await carrierMetadata(target);
  if(metadata.sizes.some((size,i)=>size!==source.sizes[i]))throw Error('DSH_RUNTIME_INTEGRITY');
}

async function snapshotReady(directory,id){
  const marker=join(directory,READY);
  try{
    const st=await lstat(marker);
    if(!st.isFile()||st.isSymbolicLink())throw Error("DSH_RUNTIME_MARKER_INVALID");
    return st.size===id.length&&await readFile(marker,"utf8")===id;
  }catch(error){if(error.code==="ENOENT")return false;throw error;}
}

async function copyDshTree(source,target){
  const files=[];
  const walk=async(from,to,root=false)=>{
    if(!root)await mkdir(to);
    for(const entry of await readdir(from,{withFileTypes:true})){
      const src=join(from,entry.name),dest=join(to,entry.name);
      if(entry.isSymbolicLink())throw Error('DSH_RUNTIME_LINK');
      if(entry.isDirectory())await walk(src,dest);
      else if(entry.isFile())files.push({src,dest});
      else throw Error('DSH_RUNTIME_SPECIAL_FILE');
    }
  };
  await walk(source,target,true);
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
  const metadata=await phase('installed runtime metadata',()=>carrierMetadata(source));
  const {snapshotId}=metadata;
  // The host holds its exclusive lease throughout preparation. The completion
  // marker, written last, is the only publication boundary: Windows does not
  // need to rename a freshly copied directory with thousands of files.
  await mkdir(store,{recursive:true});
  const storeStat=await lstat(store);
  if(!storeStat.isDirectory()||storeStat.isSymbolicLink())throw Error('DSH_RUNTIME_STORE');
  const target=join(store,snapshotId);
  let existing;
  try{existing=await lstat(target);}catch(error){if(error.code!=='ENOENT')throw error;}
  if(existing){
    if(!existing.isDirectory()||existing.isSymbolicLink())throw Error('DSH_RUNTIME_INTEGRITY');
    if(await snapshotReady(target,snapshotId)){
      await phase('existing snapshot check',()=>checkCarrier(target,metadata));
      return {directory:target,snapshotId};
    }
    await phase('remove incomplete snapshot',()=>rm(target,{recursive:true,force:true,maxRetries:3,retryDelay:200}));
  }
  await mkdir(target);
  try{
    await phase('file copy',()=>copyDshTree(source,target));
    await phase('copied runtime check',()=>checkCarrier(target,metadata));
    if((await phase('source metadata recheck',()=>carrierMetadata(source))).snapshotId!==snapshotId)throw Error('DSH_RUNTIME_CHANGED');
    await phase('mark snapshot ready',()=>writeFile(join(target,READY),snapshotId,{flag:'wx'}));
    return {directory:target,snapshotId};
  }catch(error){
    await rm(target,{recursive:true,force:true,maxRetries:3,retryDelay:200}).catch(()=>{});
    throw error;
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

/** Keep the verified current carrier and one rollback snapshot. Never touch
 * the installation, Home, staging directories, or any non-snapshot entry. */
export async function pruneDshRuntimes(store,active) {
  if(!SNAPSHOT_ID.test(active))throw Error('DSH_RUNTIME_SNAPSHOT_ID');
  const stat=await lstat(store);
  if(!stat.isDirectory()||stat.isSymbolicLink())throw Error('DSH_RUNTIME_STORE');
  const current=await lstat(join(store,active));
  if(!current.isDirectory()||current.isSymbolicLink()||!await snapshotReady(join(store,active),active))throw Error('DSH_RUNTIME_INTEGRITY');
  const candidates=[];
  for(const entry of await readdir(store,{withFileTypes:true})){
    if(!SNAPSHOT_ID.test(entry.name)||entry.name===active||!entry.isDirectory()||entry.isSymbolicLink())continue;
    const path=join(store,entry.name),info=await lstat(path);
    if(!info.isDirectory()||info.isSymbolicLink())continue;
    candidates.push({name:entry.name,path,at:info.mtimeMs,ready:await snapshotReady(path,entry.name)});
  }
  candidates.sort((a,b)=>b.at-a.at||a.name.localeCompare(b.name));
  const removed=[];
  const rollback=candidates.find(entry=>entry.ready);
  for(const entry of candidates.filter(entry=>entry!==rollback)){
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
      const { directory, snapshotId } = await this.prepare(this.source, this.store, this.progress);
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
      if(snapshotId&&resolve(directory)===resolve(this.store,snapshotId))
        await pruneDshRuntimes(this.store,snapshotId).catch(()=>{});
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

