import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import { WorkbenchSettings, type WorkbenchProject, type WorkbenchSnapshot } from '../../src/WorkbenchProjects';
import '../../src/desktop.css';
const project:WorkbenchProject={id:'wb-fixture',name:'CodexMobileUI',members:[{hostId:'6v',projectId:'a',backends:['codex','dsh']},{hostId:'noha',projectId:'b',backends:['codex','dsh']}],defaultTarget:null};
const projects=[{id:'a',hostId:'6v',name:'CodexMobileUI',roots:['C:/source/CodexMobileUI'],position:0},{id:'b',hostId:'noha',name:'CodexMobileUI',roots:['C:/source/CodexMobileUI'],position:0}];
function App(){
 const [snapshot,setSnapshot]=useState<WorkbenchSnapshot>({revision:1,projects:[project],rules:{'wb-fixture':{state:'conflict',text:'# Project rules\n',stamp:'test',files:[{target:{hostId:'6v'},path:'C:/source/CodexMobileUI/AGENTS.md',text:'# Rule A\nBuild on 6v.'},{target:{hostId:'noha'},path:'C:/source/CodexMobileUI/AGENTS.md',text:'# Rule B\nDeploy on noha.'}]}}});
 return <WorkbenchSettings project={snapshot.projects[0]} snapshot={snapshot} projects={projects} onClose={()=>{}} onCreateNative={()=>{}} mutate={async body=>{const next={...snapshot,revision:snapshot.revision+1};if(body.action==='resolve')next.rules={...next.rules,'wb-fixture':{...next.rules['wb-fixture'],state:'synced',text:String(body.text)}};setSnapshot(next);return next;}}/>;
}
createRoot(document.getElementById('root')!).render(<App/>);
