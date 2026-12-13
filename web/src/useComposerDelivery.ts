import { useRef, useState } from 'react';
import type { AgentBackend, HostId, Message } from './types';
import type { SendOptions } from './useLiveCodex';
import type { useLiveAgents } from './useLiveAgents';
import { conversationIdentityKey } from './agentIdentity.ts';
import { localMessageId } from './browserHelpers.ts';
import { addOptimisticSubmission, reconcileOptimisticAfterRead, type OptimisticSubmission } from './optimisticSubmissions.ts';

type Send = ReturnType<typeof useLiveAgents>['send'];
type Result = Awaited<ReturnType<Send>>;
export type DeliveryPlan = {
  hostId: HostId; backend: AgentBackend; threadId: string | null; projectId: string | null;
  submissionKey: string; text: string; canonical: readonly Message[];
  options: SendOptions;
  onCreated: (threadId: string, threadKey: string) => void;
  onResult: (result: Result, threadKey: string) => void;
};

const rejected = new Set([
  'TEXT_OR_IMAGE_REQUIRED_OR_TOO_LONG','IMAGE_FORMAT_OR_SIZE_UNSUPPORTED','DOCUMENT_FORMAT_OR_SIZE_UNSUPPORTED',
  'DOCUMENT_REFERENCES_TOO_LONG','QUEUE_IMAGES_UNSUPPORTED','PATH_HOSTS_UNAVAILABLE','PATH_RESOLVE_UNCONFIRMED',
  'PATH_RESOLVE_FAILED','PERMISSION_NOT_ALLOWED','MODEL_NOT_AVAILABLE','EFFORT_NOT_AVAILABLE','RPC_NOT_ALLOWED',
  'PROJECT_AGENT_MISMATCH','PROJECT_UNAVAILABLE','PROJECT_ROOT_UNAVAILABLE','PLAN_MODEL_UNAVAILABLE',
  'IMAGE_REQUEST_REJECTED','IMAGE_UPLOAD_OFFSET_MISMATCH','ATTACHMENT_CONNECTION_LOST','AGENT_IDENTITY_UNKNOWN',
  'AGENT_IDENTITY_AMBIGUOUS','DSH_MENTIONS_UNSUPPORTED','DSH_MESSAGE_INVALID',
]);
export function classifyDeliveryFailure(error: unknown, aborted: boolean) {
  const reason=error instanceof Error?error.message:'';
  if(reason==='PATH_AMBIGUOUS')return {kind:'rejected' as const,notice:'同一个绝对路径在两台电脑都存在，请改用明确的网络共享路径后再发送'};
  if(reason==='NEXT_PERMISSION_UNCONFIRMED')return {kind:'rejected' as const,notice:'下一轮的权限未获确认，草稿和权限选择已保留'};
  if(aborted)return {kind:'rejected' as const,notice:'附件上传已取消，草稿和所选文件仍保留'};
  if(reason.startsWith('QUOTA_GUARD_')||rejected.has(reason))return {kind:'rejected' as const,notice:'发送未开始，草稿和附件已保留（'+reason+'）'};
  return {kind:'uncertain' as const,notice:'服务器未确认发送结果'+(/^[A-Z][A-Z0-9_]{2,79}$/.test(reason)?' ('+reason+')':'')+'，草稿已保留；请刷新实际记录后再决定是否重试'};
}

/** Delivery owns exactly one in-flight mutation, upload cancellation and the
 * optimistic timeline. Navigation and draft editing remain client concerns. */
export function useComposerDelivery(sendNative: Send, notice: (text:string)=>void) {
  const busy=useRef(false),upload=useRef<AbortController|null>(null);
  const [submitting,setSubmitting]=useState(false),[stopping,setStopping]=useState(false);
  const [uploadProgress,setUploadProgress]=useState<number|null>(null);
  const [uploadPhase,setUploadPhase]=useState<'uploading'|'sending'|null>(null);
  const [optimisticSubmissions,setOptimisticSubmissions]=useState<OptimisticSubmission[]>([]);
  const isBusy=()=>busy.current;
  function begin(){if(busy.current)return false;busy.current=true;setSubmitting(true);return true;}
  function finish(){busy.current=false;setSubmitting(false);}
  function reconcile(key:string,messages:readonly Message[]){setOptimisticSubmissions(old=>reconcileOptimisticAfterRead(old,key,messages));}
  function submit(plan:DeliveryPlan){
    if(!begin())return false;
    const {hostId,backend,threadId,projectId,submissionKey,text,canonical,options}=plan;
    const id='web-submit-'+localMessageId(),controller=new AbortController();
    const images=options.images?.length??0,documents=options.documents?.length??0,attached=images+documents>0;
    const key=(nativeId:string)=>'thread:'+conversationIdentityKey({hostId,backend,id:nativeId});
    const change=(update:(row:OptimisticSubmission)=>OptimisticSubmission)=>setOptimisticSubmissions(old=>old.map(row=>row.id===id?update(row):row));
    const remove=()=>setOptimisticSubmissions(old=>old.filter(row=>row.id!==id));
    upload.current=controller;
    setUploadPhase(attached&&backend==='dsh'?'uploading':'sending');
    setUploadProgress(attached?(backend==='dsh'?0:100):null);
    setOptimisticSubmissions(old=>addOptimisticSubmission(old,{id,hostId,key:submissionKey,text,submittedText:text,imageCount:images,fileCount:documents,...(backend==='dsh'?{afterNativeSeq:Number.MAX_SAFE_INTEGER}:{})},canonical));
    void (async()=>{
      try{
        const result=await sendNative(hostId,threadId,projectId,text,{
          ...options,backend,signal:controller.signal,
          onUploadsDone:()=>{if(upload.current===controller){upload.current=null;setUploadPhase('sending');}},
          onUploadProgress:(received,total)=>{if(upload.current===controller)setUploadProgress(total>0?Math.round(received/total*100):null);},
          onCreated:nativeId=>{const next=key(nativeId);plan.onCreated(nativeId,next);change(row=>({...row,key:next}));},
          onAccepted:(nativeId,turnId,steered)=>change(row=>({...row,key:key(nativeId),turnId,steered})),
          onDshPrompt:(cursor,submittedText)=>change(row=>({...row,afterNativeSeq:cursor,submittedText})),
        });
        const next=key(result.threadId);
        if(result.queued)remove();else change(row=>({...row,key:next,status:'accepted'}));
        // A confirmed native send must not become uncertain because a local
        // navigation/draft update throws after acknowledgement.
        try{plan.onResult(result,next);}catch{notice('消息已确认发送，界面状态更新失败，请刷新核对');}
        if(result.goalFailed)notice('消息已发送，但目标设置失败，请单独重试');
      }catch(error){
        const failure=classifyDeliveryFailure(error,controller.signal.aborted);
        if(failure.kind==='rejected')remove();else change(row=>({...row,status:'uncertain'}));
        notice(failure.notice);
      }finally{
        if(upload.current===controller)upload.current=null;
        finish();setUploadProgress(null);setUploadPhase(null);
      }
    })();
    return true;
  }
  function stop(operation:()=>Promise<unknown>){
    if(busy.current)return false;busy.current=true;setStopping(true);
    void operation().catch(()=>notice('停止状态未确认，请刷新核对')).finally(()=>{busy.current=false;setStopping(false);});return true;
  }
  return {submitting,stopping,uploadProgress,uploadPhase,optimisticSubmissions,isBusy,begin,finish,submit,stop,reconcile,cancelUpload:()=>upload.current?.abort()};
}
