import { readFile, writeFile, rename, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
const id = v => typeof v === 'string' && /^[\w-]{1,128}$/.test(v);
const workbenchId = v => typeof v === 'string' && /^wb-[\w-]{1,120}$/.test(v);
const backend = v => v === 'codex' || v === 'dsh';
const maxText = 131072;
const validText = v => typeof v === 'string' && !v.includes('\0') && Buffer.byteLength(v) <= maxText;
const normalize = v => v.replace(/\r\n/g, '\n');
const nativeProjectKey = m => JSON.stringify([m.hostId,m.projectId]);
export const memberKey = (m,b) => JSON.stringify([m.hostId,m.projectId,b]);
const memberKeys = p => p.members.flatMap(m=>m.backends.map(b=>memberKey(m,b)));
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
export class WorkbenchStore {
  constructor(path, hosts, access) {
    this.path=path; this.hosts=hosts; this.access=access;
    this.state=null; this.tail=Promise.resolve(); this.status={}; this.syncJob=null; this.loading=null; this.readers=0; this.readWaiters=[];
  }
  serial(fn) { const next=this.tail.then(fn);this.tail=next.catch(()=>{});return next; }
  async load() {
    if (!this.state) {
      this.loading??=(async()=>{
        try {this.state=JSON.parse(await readFile(this.path,'utf8'));}
        catch(e){if(e.code!=='ENOENT')throw e;this.state={revision:0,projects:[],rules:{}};}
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
  snapshot() {return structuredClone({revision:this.state.revision,projects:this.state.projects,rules:this.status});}
  async read() {await this.load();return this.snapshot();}
  groups() {
    return ['codex','dsh'].map(b=>({key:'global:'+b,targets:this.hosts().map(hostId=>({hostId,backend:b}))}))
      .concat(this.state.projects.map(p=>({key:p.id,targets:p.members.map(m=>({hostId:m.hostId,projectId:m.projectId}))})));
  }
  sharesNativeTarget(group,other){
    return group.targets.some(t=>t.projectId&&other.targets.some(o=>o.projectId&&nativeProjectKey(t)===nativeProjectKey(o)));
  }
  async mutate(body) {
    return this.serial(async()=>{
      await this.load();
      if (!body || body.revision!==this.state.revision) throw Error('WORKBENCH_CONFLICT');
      if (body.action==='put') {
        const p=body.project;
        if(!p||!workbenchId(p.id)||typeof p.name!=='string'||!p.name.trim()||Array.from(p.name.trim()).length>80||/[\x00-\x1f]/.test(p.name.trim())||
          !Array.isArray(p.members)||p.members.length>64||p.members.some(m=>!m||!this.hosts().includes(m.hostId)||!id(m.projectId)||
          !Array.isArray(m.backends)||!m.backends.length||m.backends.some(b=>!backend(b))||new Set(m.backends).size!==m.backends.length))throw Error('WORKBENCH_INVALID');
        const keys=memberKeys(p);
        if(new Set(p.members.map(nativeProjectKey)).size!==p.members.length||new Set(keys).size!==keys.length||this.state.projects.some(other=>other.id!==p.id&&memberKeys(other).some(key=>keys.includes(key))))throw Error('WORKBENCH_DUPLICATE');
        const next={id:p.id,name:p.name.trim(),members:p.members.map(m=>({hostId:m.hostId,projectId:m.projectId,backends:m.backends})),
          defaultTarget: typeof p.defaultTarget==='string'&&p.members.some(m=>m.backends.some(b=>JSON.stringify([m.hostId,m.projectId,b])===p.defaultTarget))?p.defaultTarget:null};
        const index=this.state.projects.findIndex(x=>x.id===p.id);
        if(index<0){if(!next.members.length)throw Error('WORKBENCH_MEMBER_REQUIRED');if(this.state.projects.length>=100)throw Error('WORKBENCH_LIMIT');this.state.projects.push(next);}else this.state.projects[index]=next;
        delete this.status[p.id];
      } else if(body.action==='delete'&&workbenchId(body.id)){
        this.state.projects=this.state.projects.filter(p=>p.id!==body.id);delete this.state.rules[body.id];delete this.status[body.id];
      } else if(body.action==='move'&&workbenchId(body.id)&&[-1,1].includes(body.direction)){
        const i=this.state.projects.findIndex(p=>p.id===body.id), j=i+body.direction;
        if(i>=0&&j>=0&&j<this.state.projects.length)[this.state.projects[i],this.state.projects[j]]=[this.state.projects[j],this.state.projects[i]];
      } else if(body.action==='resolve'){
        const group=this.groups().find(g=>g.key===body.key);
        if(!group||!validText(body.text)||typeof body.stamp!=='string')throw Error('WORKBENCH_INVALID');
        const otherGroups=this.groups().filter(g=>g.key!==group.key);
        if(otherGroups.some(g=>this.sharesNativeTarget(group,g)))throw Error('RULES_DUPLICATE');
        const files=await this.collect(group);
        const others=await Promise.all(otherGroups.map(g=>this.collect(g)));
        if(others.some(g=>g.rows.some(r=>files.rows.some(f=>f.key===r.key))))throw Error('RULES_DUPLICATE');
        if(files.offline.length||!files.rows.length||this.stamp(files.rows)!==body.stamp)throw Error('RULES_CHANGED');
        await this.apply(group,files.rows,normalize(body.text));
      } else throw Error('WORKBENCH_INVALID');
      this.state.revision++;await this.persist();
      return this.snapshot();
    });
  }
  stamp(rows){return JSON.stringify(rows.map(r=>[r.key,r.file.revision]).sort((a,b)=>a[0].localeCompare(b[0])));}
  async readTarget(target,options){
    if(this.readers>=8)await new Promise(resolve=>this.readWaiters.push(resolve));
    else this.readers++;
    try{return await this.access(target,undefined,options);}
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
  async initialBase(rows){
    const existing=rows.filter(r=>r.file.exists);
    if(existing.length<2||existing.some(r=>!r.target.projectId))return null;
    try{
      const histories=await Promise.all(existing.map(r=>this.readTarget(r.target,{history:true})));
      const common=histories[0]?.commits?.find(c=>histories.every(h=>h.commits?.includes(c)));
      if(!common)return null;
      const bases=await Promise.all(existing.map(r=>this.readTarget(r.target,{baseCommit:common})));
      if(!bases.every(b=>validText(b.base)&&normalize(b.base)===normalize(bases[0].base)))return null;
      return normalize(bases[0].base);
    }catch{return null;}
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
      const owners=new Map();
      for(const {group,rows} of all)for(const r of rows){const list=owners.get(r.key)??[];list.push(group.key);owners.set(r.key,list);}
      for(const {group,rows,offline} of all){
        const old=this.state.rules[group.key];
        const status=(state,text)=>{this.status[group.key]={state,text,stamp:this.stamp(rows),offline,files:rows.map(r=>({target:r.target,text:r.file.text,path:r.file.path}))};};
        if(groups.some(g=>g.key!==group.key&&this.sharesNativeTarget(group,g))){status('duplicate',old?.text??'');continue;}
        if(offline.length||!rows.length){status('offline',old?.text??'');continue;}
        if(rows.some(r=>owners.get(r.key).length>1)){status('duplicate',old?.text??'');continue;}
        let text=old?.text;
        if(text===undefined){
          const existing=rows.filter(r=>r.file.exists).map(r=>normalize(r.file.text));
          if(new Set(existing).size>1){
            const base=await this.initialBase(rows);
            if(base===null){status('conflict','');continue;}
            text=base;
            for(const version of existing){
              text=await mergeRules(base,text,version);
              if(text===null)break;
            }
            if(text===null){status('conflict',base);continue;}
          }else text=existing[0]??'';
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
