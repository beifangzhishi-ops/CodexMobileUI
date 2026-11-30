// Select a complete, durable text block from the native DSH journal.
export function dshPublicationText(records,itemId){
  for(const row of records??[]){
    const event=row?.event;
    if(event?.type!=='assistant/message'||!Number.isSafeInteger(event.seq))continue;
    const message=event.data?.message;
    const key=typeof message?.id==='string'&&message.id?message.id:'dsh-event-'+event.seq;
    for(const [i,block] of (Array.isArray(message?.content)?message.content:[]).entries()){
      if(key+'-'+i===itemId&&block?.type==='text'&&typeof block.text==='string'&&block.text.length<=262144)return block.text;
    }
  }
  return null;
}
export async function readDshPublicationText(peer,sessionId,itemId){
  const address={kind:'session',sessionId};
  let page=await peer.first('session/follow',{request:{address,maxMessages:100}});
  if(page?.type!=='snapshot'||page.header?.id!==sessionId||page.header.origin==='subagent'||!Number.isSafeInteger(page.cursor))throw Error('PUBLICATION_SELECTION_INVALID');
  const throughSeq=page.cursor;
  for(let i=0;i<100;i++){
    const found=dshPublicationText(page.records,itemId);
    if(found!==null)return found;
    if(!page.hasMore)break;
    const beforeSeq=page.records?.[0]?.event?.seq;
    if(!Number.isSafeInteger(beforeSeq))break;
    const next=await peer.call('session/page',{request:{address,throughSeq,beforeSeq,maxMessages:100}});
    if(!next?.records?.length||next.records[0].event?.seq>=beforeSeq)break;
    page=next;
  }
  throw Error('PUBLICATION_SELECTION_NOT_FOUND');
}
