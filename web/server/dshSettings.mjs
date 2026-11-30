import { createHash, randomUUID } from 'node:crypto';
import { open, lstat, realpath, rename, unlink, readFile } from 'node:fs/promises';
import { join } from 'node:path';
const limit = 131072;
const locks = new Map();
const forbidden = new Set(['__proto__','constructor','prototype']);
const record = value => !!value && typeof value === 'object' && !Array.isArray(value);
const scalar = v => typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length <= 4096 && !v.includes('\0'));

async function configDirectory(home,kind){
  let dir=home;
  for(const part of kind==='profilePatch'?['profiles','web']:[]){
    const current=await lstat(dir);if(!current.isDirectory()||current.isSymbolicLink())throw Error('DSH_RULES_DIRECTORY');
    dir=join(dir,part);
  }
  return dir;
}
export async function readDshRules(home,kind='globalRules') {
  home=await configDirectory(home,kind);
  const dir = await lstat(home);
  if (!dir.isDirectory() || dir.isSymbolicLink()) throw Error('DSH_RULES_DIRECTORY');
  const filename=kind==='profilePatch'?'cordis.patch.yml':'AGENTS.md';
  const path = join(await realpath(home),filename);
  let file;
  try { file = await lstat(path); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (file && (!file.isFile() || file.isSymbolicLink() || file.size > limit)) throw Error('DSH_RULES_FILE');
  const bytes = file ? await readFile(path) : Buffer.alloc(0);
  if (bytes.length > limit) throw Error('DSH_RULES_LIMIT');
  const text = new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  return { kind, filename, path, text, exists:!!file,
    revision:file?'sha256:'+createHash('sha256').update(bytes).digest('hex'):'missing' };
}
export async function writeDshRules(home,{text,revision},kind='globalRules') {
  if (typeof text !== 'string' || text.includes('\0') || Buffer.byteLength(text)>limit ||
    typeof revision !== 'string' || !/^(missing|sha256:[a-f0-9]{64})$/.test(revision)) throw Error('DSH_RULES_INPUT');
  const before = locks.get(home) ?? Promise.resolve();
  let release; const next=new Promise(r=>release=r); locks.set(home,next);
  await before;
  try {
    const current=await readDshRules(home,kind);
    if(current.revision!==revision)throw Error('DSH_RULES_CONFLICT');
    const temp=current.path+'.mobile-'+randomUUID()+'.tmp';
    try {
      const file=await open(temp,'wx',0o600);
      try{await file.writeFile(text,'utf8');await file.sync();}finally{await file.close();}
      const latest=await readDshRules(home,kind);
      if(latest.path!==current.path||latest.revision!==revision)throw Error('DSH_RULES_CONFLICT');
      await rename(temp,current.path);
    } finally { await unlink(temp).catch(()=>{}); }
    return readDshRules(home,kind);
  } finally { release(); if(locks.get(home)===next)locks.delete(home); }
}

/** Edit only an existing redacted scalar exposed by the native schema. Never expose
 * credentials or arbitrary configuration keys; native Settings owns validation and revision. */
export function settingMutationAllowed(description,p) {
  if(!description?.writable||!Array.isArray(description.namespaces)||!record(p)||
    typeof p.ns!=='string'||!Array.isArray(p.path)||p.path.length<1||p.path.length>8||
    !p.path.every(k=>typeof k==='string'&&k.length>0&&k.length<=128&&!forbidden.has(k))||
    !Number.isSafeInteger(p.revision)||!scalar(p.value))return false;
  const row=description.namespaces.find(x=>x.ns===p.ns);
  if(!row||row.revision!==p.revision||!Array.isArray(row.secrets))return false;
  if(row.secrets.some(s=>Array.isArray(s.path)&&(s.path.every((k,i)=>p.path[i]===k)||p.path.every((k,i)=>s.path[i]===k))))return false;
  let old=row.value;
  for(const k of p.path){if(!record(old)||!Object.hasOwn(old,k))return false;old=old[k];}
  return scalar(old)&&typeof old===typeof p.value;
}
