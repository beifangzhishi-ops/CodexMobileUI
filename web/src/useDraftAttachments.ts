import { useEffect, useRef, useState } from 'react';
import type { AgentBackend } from './types';
import { documentFileAllowed } from './documentUpload';
import { localMessageId } from './browserHelpers';

export type PastedImage = { id: string; file: File; url: string };
export type PastedDocument = { id: string; file: File };
export const imageAllowed = (file: Pick<File,'type'|'size'>, backend: AgentBackend) => {
  const types = ['image/png','image/jpeg','image/webp','image/gif',...(backend==='codex'?['image/bmp']:[])];
  return types.includes(file.type) && file.size >= 8 && file.size <= (backend==='dsh'?4:8)*1024*1024;
};

/** The draft owns object URLs and exact attachment identities. A late send
 * acknowledgement may remove only its captured IDs, never a newer selection. */
export function useDraftAttachments() {
  const images=useRef<PastedImage[]>([]), documents=useRef<PastedDocument[]>([]);
  const [pastedImages,setImages]=useState<PastedImage[]>([]);
  const [pastedDocuments,setDocuments]=useState<PastedDocument[]>([]);
  function replaceImages(next:PastedImage[]){images.current=next;setImages(next);}
  function replaceDocuments(next:PastedDocument[]){documents.current=next;setDocuments(next);}
  function clearSubmittedImages(ids:ReadonlySet<string>){
    replaceImages(images.current.filter(item=>{if(!ids.has(item.id))return true;URL.revokeObjectURL(item.url);return false;}));
  }
  function clearSubmittedDocuments(ids:ReadonlySet<string>){replaceDocuments(documents.current.filter(item=>!ids.has(item.id)));}
  function clearImages(){clearSubmittedImages(new Set(images.current.map(item=>item.id)));replaceDocuments([]);}
  function addImages(files:File[],backend:AgentBackend):string|null {
    if(!files.length)return null;
    if(files.length+images.current.length+documents.current.length>4)return '每条消息最多添加 4 个文件或图片';
    if(files.some(file=>!imageAllowed(file,backend)))return backend==='dsh'?'DSH 图片需为 PNG、JPG、WebP 或 GIF，单张不超过 4 MB':'图片需为 PNG、JPG、WebP、GIF 或 BMP，单张不超过 8 MB';
    if(backend==='dsh'&&[...images.current.map(item=>item.file),...files].reduce((sum,file)=>sum+Math.ceil(file.size/3)*4,0)>12*1024*1024)return 'DSH 图片总编码大小不能超过 12 MB';
    replaceImages([...images.current,...files.map(file=>({id:localMessageId(),file,url:URL.createObjectURL(file)}))]);
    return null;
  }
  function addDocuments(files:File[]):string|null {
    if(!files.length)return null;
    if(files.length+images.current.length+documents.current.length>4)return '每条消息最多添加 4 个文件或图片';
    if(files.some(file=>!documentFileAllowed(file)))return '文件类型不支持，或名称、大小不符合限制（单个最大 8 MB）';
    replaceDocuments([...documents.current,...files.map(file=>({id:localMessageId(),file}))]);return null;
  }
  useEffect(()=>()=>{for(const item of images.current)URL.revokeObjectURL(item.url);images.current=[];documents.current=[];},[]);
  return {pastedImages,pastedDocuments,clearImages,clearSubmittedImages,clearSubmittedDocuments,addImages,addDocuments,
    removeImage:(id:string)=>clearSubmittedImages(new Set([id])),removeDocument:(id:string)=>clearSubmittedDocuments(new Set([id]))};
}
