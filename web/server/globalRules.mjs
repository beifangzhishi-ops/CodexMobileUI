import { readFile, writeFile, rename, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
const maxText = 131072;
const validText = v => typeof v === 'string' && !v.includes('\0') && Buffer.byteLength(v) <= maxText;
const normalize = v => v.replace(/\r\n/g, '\n');
export async function mergeRules(base, ours, theirs) {
  if (ours === theirs || theirs === base) return ours;
  if (ours === base) return theirs;
  const dir = await mkdtemp(join(tmpdir(), 'mobileui-rules-'));
  try {
    const paths = ['ours', 'base', 'theirs'].map(name => join(dir, name));
    await Promise.all(paths.map((path,i) => writeFile(path,[ours,base,theirs][i], 'utf8')));
    try {
      const { stdout } = await run('git', ['merge-file','-p',...paths], {windowsHide:true,maxBuffer: maxText * 4,timeout:15000});
      if (!validText(stdout)) throw Error('RULES_LIMIT');
      return stdout;
    } catch (e) {
      if (typeof e.code === 'number' && e.code > 0 && e.code < 128) return null;
      throw e;
    }
  } finally { await rm(dir,{recursive:true,force:true}); }
}
export class GlobalRulesStore {
  constructor(path, hosts, access) {
    this.path=path; this.hosts=hosts; this.access=access;
    this.state=null; this.tail=Promise.resolve(); this.status={}; this.syncJob=null; this.loading=null; this.readers=0; this.readWaiters=[];
  }
  serial(fn) { const next=this.tail.then(fn);this.tail=next.catch(()=>{});return next; }
  async load() {
    if (!this.state) {
      this.loading??=(async()=>{
        try {this.state=JSON.parse(await readFile(this.path,'utf8'));}
        catch(e){if(e.code!=='ENOENT')throw e;this.state={revision:0,rules:{}};}
      })().finally(()=>{this.loading=null;});
      await this.loading;
    }
    return this.state;
  }
  async persist() {
    await mkdir(dirname(this.path),{recursive:true});
    const temp=this.path+'.'+randomUUID()+'.tmp';
    try {
      await writeFile(temp,JSON.stringify(this.state),{encoding:'utf8',flag:'wx',mode:0o600});
      for(let attempt=0;;attempt++){
        try{await rename(temp,this.path);break;}
        catch(e){if(attempt>=9||!['EPERM','EBUSY','EACCES'].includes(e.code))throw e;await pause(50*(attempt+1));}
      }
    } finally {await rm(temp,{force:true}).catch(()=>{});}
  }
  snapshot() {return structuredClone({revision:this.state.revision,rules:this.status});}
  async read() {await this.load();return this.snapshot();}
  groups() {
    return ['codex','dsh'].map(backend=>({key:'global:'+backend,targets:this.hosts().map(hostId=>({hostId,backend}))}));
  }
  async mutate(body) {
    return this.serial(async()=>{
      await this.load();
      if (!body || body.revision!==this.state.revision) throw Error('RULES_CHANGED');
      const group=this.groups().find(g=>g.key===body.key);
      if(body.action!=='resolve'||!group||!validText(body.text)||typeof body.stamp!=='string')throw Error('RULES_INVALID');
      const files=await this.collect(group);
      if(files.offline.length||!files.rows.length||this.stamp(files.rows)!==body.stamp)throw Error('RULES_CHANGED');
      await this.apply(group,files.rows,normalize(body.text));
      this.state.revision++;await this.persist();
      return this.snapshot();
    });
  }
  stamp(rows){return JSON.stringify(rows.map(r=>[r.key,r.file.revision]).sort((a,b)=>a[0].localeCompare(b[0])));}
  async readTarget(target){
    if(this.readers>=8)await new Promise(resolve=>this.readWaiters.push(resolve));
    else this.readers++;
    try{return await this.access(target);}
    finally{const next=this.readWaiters.shift();if(next)next();else this.readers--;}
  }
  async collect(group){
    const results=await Promise.all(group.targets.map(async target=>{
      try {
        const file=await this.readTarget(target);
        if(!file||!validText(file.text)||typeof file.path!=='string'||typeof file.revision!=='string')throw Error('RULES_UNAVAILABLE');
        return {target,file,key:JSON.stringify([target.hostId,file.path.replace(/\\/g,'/').toLowerCase()])};
      }catch(e){return {target,reason:/^[A-Z_]{3,80}$/.test(e?.message??'')?e.message:'RULES_UNAVAILABLE'};}
    }));
    const rows=[...new Map(results.filter(r=>r.file).map(r=>[r.key,r])).values()];
    return {rows,offline:results.filter(r=>!r.file).map(r=>({...r.target,reason:r.reason}))};
  }
  async apply(group,rows,text){
    const previous=this.state.rules[group.key]??{bases:{}};
    const next={text,bases:{...previous.bases}};
    // Persist the intended common version and each observed base before any writes.
    for(const r of rows)next.bases[r.key]=normalize(r.file.text);
    this.state.rules[group.key]=next;await this.persist();
    let pending=false;
    for(const r of rows){
      try {
        if(normalize(r.file.text)!==text){
          const written=await this.access(r.target,{text,revision:r.file.revision,filename:r.file.filename});
          r.file=written;
          if(normalize(written.text)!==text)throw Error('RULES_CHANGED');
        }
        next.bases[r.key]=text;await this.persist();
      }catch{pending=true;}
    }
    this.status[group.key]={state:pending?'pending':'synced',text,stamp:this.stamp(rows),files:rows.map(r=>({target:r.target,text:r.file.text,path:r.file.path}))};
  }
  sync(){
    if(this.syncJob)return this.syncJob;
    this.syncJob=this.serial(async()=>{
      await this.load();
      const groups=this.groups();
      const all=await Promise.all(groups.map(async group=>({group,...await this.collect(group)})));
      for(const {group,rows,offline} of all){
        const old=this.state.rules[group.key];
        const status=(state,text)=>{this.status[group.key]={state,text,stamp:this.stamp(rows),offline,files:rows.map(r=>({target:r.target,text:r.file.text,path:r.file.path}))};};
        if(offline.length||!rows.length){status('offline',old?.text??'');continue;}
        let text=old?.text;
        if(text===undefined){
          const existing=rows.filter(r=>r.file.exists).map(r=>normalize(r.file.text));
          if(new Set(existing).size>1){status('conflict','');continue;}
          text=existing[0]??'';
        } else {
          let conflict=false;
          for(const r of rows){
            const remote=normalize(r.file.text), base=old.bases[r.key];
            if(base===undefined){
              if(r.file.exists&&remote!==text){conflict=true;break;}
              continue;
            }
            const merged=await mergeRules(base,text,remote);
            if(merged===null){conflict=true;break;}text=merged;
          }
          if(conflict){status('conflict',old.text);continue;}
        }
        if(!old||old.text!==text||rows.some(r=>old.bases[r.key]!==text||normalize(r.file.text)!==text)){
          await this.apply(group,rows,text);
        }else status('synced',text);
      }
      return this.snapshot();
    }).finally(()=>{this.syncJob=null;});
    return this.syncJob;
  }
}
