import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import { WorkbenchCreateDialog, WorkbenchSettings, projectActivity, type WorkbenchProject, type WorkbenchSnapshot } from '../../src/WorkbenchProjects';
import '../../src/desktop.css';
const project:WorkbenchProject={id:'wb-fixture',name:'CodexMobileUI',members:[{hostId:'6v',projectId:'a',backends:['codex','dsh']},{hostId:'noha',projectId:'b',backends:['codex','dsh']}],defaultTarget:null};
const projects=[{id:'a',hostId:'6v',name:'CodexMobileUI',roots:['C:/source/CodexMobileUI'],position:0},{id:'b',hostId:'noha',name:'CodexMobileUI',roots:['C:/source/CodexMobileUI'],position:0}];
function App(){
 const [snapshot,setSnapshot]=useState<WorkbenchSnapshot>({revision:1,projects:[project],rules:{'wb-fixture':{state:'conflict',text:'# Project rules\n',stamp:'test',files:[{target:{hostId:'6v'},path:'C:/source/CodexMobileUI/AGENTS.md',text:'# Rule A\nBuild on 6v.'},{target:{hostId:'noha'},path:'C:/source/CodexMobileUI/AGENTS.md',text:'# Rule B\nDeploy on noha.'}]}}});
 return <WorkbenchSettings project={snapshot.projects[0]} snapshot={snapshot} projects={projects} onClose={()=>{}} onCreateNative={()=>{}} onAssociationSaved={()=>{}} mutate={async body=>{const next={...snapshot,revision:snapshot.revision+1};if(body.action==='resolve')next.rules={...next.rules,'wb-fixture':{...next.rules['wb-fixture'],state:'synced',text:String(body.text)}};setSnapshot(next);return next;}}/>;
}
function CreateFixture(){
 const [created,setCreated]=useState<string|null>(null);
 const [body,setBody]=useState<Record<string,unknown>|null>(null);
 const snapshot:WorkbenchSnapshot={revision:1,projects:[{...project,members:[{hostId:'6v',projectId:'a',backends:['codex']},project.members[1]]}],rules:{}};
 const options=[...projects,{id:'c',hostId:'6v',name:'Existing Alpha',roots:['C:/source/alpha'],position:2},{id:'d',hostId:'noha',name:'Existing Beta',roots:['C:/source/beta'],position:3},{id:'e',hostId:'6v',name:'A very long project name that must stay on a single line on the phone',roots:['C:/source/extra'],position:4}];
 const activity=projectActivity([{id:'session-00000000-0000-0000-0000-000000000001',hostId:'noha',project:'d',updatedAt:300},{id:'codex-thread',hostId:'6v',project:'c',updatedAt:200},{id:'session-00000000-0000-0000-0000-000000000002',hostId:'6v',project:'a',updatedAt:100}]);
 return <><WorkbenchCreateDialog activity={activity} projects={options} snapshot={snapshot} loaded={true} onClose={()=>{}} onCreated={setCreated} mutate={async request=>{setBody(request);return snapshot;}}/>
 <output id="created-workbench" data-id={created??''}>{body?JSON.stringify(body):''}</output></>;
}
function AssociationFixture(){
 const initial:WorkbenchProject={...project,members:[{hostId:'6v',projectId:'a',backends:['codex']}]};
 const other:WorkbenchProject={id:'wb-other',name:'Other',members:[{hostId:'noha',projectId:'b',backends:['dsh']}],defaultTarget:null};
 const [snapshot,setSnapshot]=useState<WorkbenchSnapshot>({revision:1,projects:[initial,other],rules:{}});
 const [body,setBody]=useState<Record<string,unknown>|null>(null);
 const [successes,setSuccesses]=useState(0);
 return <><WorkbenchSettings project={snapshot.projects[0]} snapshot={snapshot} projects={projects} onClose={()=>{}} onCreateNative={()=>{}} onAssociationSaved={()=>setSuccesses(n=>n+1)}
 mutate={async request=>{setBody(request);const next={...snapshot,revision:snapshot.revision+1,projects:[request.project as WorkbenchProject,other]};setSnapshot(next);return next;}}/>
 <output id="association-result" data-successes={successes}>{body?JSON.stringify(body):''}</output></>;
}
function MemberFixture(){
 const rows=Array.from({length:8},(_,i)=>({id:'member-'+i,hostId:'6v',name:'Project '+i+' with a long name for narrow screens',roots:['C:/source/'+i],position:i}));
 const group:WorkbenchProject={...project,members:rows.map(p=>({hostId:p.hostId,projectId:p.id,backends:['codex']}))};
 const snapshot:WorkbenchSnapshot={revision:1,projects:[group],rules:{}};
 const activity=projectActivity(rows.map((p,i)=>({id:'thread-'+i,hostId:p.hostId,project:p.id,updatedAt:i+1})));
 return <WorkbenchSettings activity={activity} project={group} snapshot={snapshot} projects={rows} onClose={()=>{}} onCreateNative={()=>{}} onAssociationSaved={()=>{}} mutate={async()=>snapshot}/>;
}
createRoot(document.getElementById('root')!).render(location.search.includes('members')?<MemberFixture/>:location.search.includes('associate')?<AssociationFixture/>:location.search.includes('create')?<CreateFixture/>:<App/>);
