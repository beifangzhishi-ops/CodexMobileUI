import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { usePreparedAttachments } from '../../src/usePreparedAttachments';
import type { AttachmentOptions, PreparedAttachments } from '../../src/attachmentPreparation';

const images = [{ file: new File([new Uint8Array(32)], 'image.png', { type: 'image/png' }) }];
const documents: { file: File }[] = [];
const uploads: { signal?: AbortSignal; resolve: (value: PreparedAttachments) => void; reject: (error: Error) => void }[] = [];
const prepare = (_host: string, _images: File[], _documents: File[], options: AttachmentOptions) =>
  new Promise<PreparedAttachments>((resolve, reject) => uploads.push({ signal: options.signal, resolve, reject }));
Object.assign(window, {
  attachmentUploads: uploads,
  finishUpload(index: number, connectionId: number) {
    uploads[index].resolve({ hostId: '6v', connectionId, imagePaths: ['fixture.png'], uploadedDocuments: [] });
  },
  failUpload(index: number) { uploads[index].reject(Error('fixture failure')); },
});

function Fixture() {
  const [connectionId, setConnectionId] = useState<number | undefined>(1);
  const state = usePreparedAttachments({ host: '6v', connectionId, enabled: true, images, documents, prepare });
  return <div id="attachment-state" data-ready={state.readyAttachments?.connectionId ?? ''} data-failed={String(state.preparingFailed)}>
    <button id="reconnect" onClick={() => setConnectionId(value => (value ?? 2) + 1)}>Reconnect</button>
    <button id="disconnect" onClick={() => setConnectionId(undefined)}>Disconnect</button>
    <button id="retry" onClick={state.retryUpload}>Retry</button>
  </div>;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
