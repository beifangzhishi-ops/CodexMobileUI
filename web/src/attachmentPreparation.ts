import type { HostId } from './types';
import { uploadDocument, type DocumentRpc, type UploadedDocument } from './documentUpload.ts';
import { obj, text } from './nativeProtocol.ts';

export type AttachmentOwner = { hostId: HostId; connectionId: number };
export type PreparedAttachments = AttachmentOwner & { imagePaths: string[]; uploadedDocuments: UploadedDocument[] };
export type AttachmentOptions = { signal?: AbortSignal; onUploadProgress?: (received: number, total: number) => void };

export function attachmentOwnerMatches(owner: AttachmentOwner, hostId: HostId, connectionId: number | undefined): boolean {
  return connectionId !== undefined && owner.hostId === hostId && owner.connectionId === connectionId;
}

async function uploadImage(hostId: HostId, file: File, request: DocumentRpc,
  onProgress: (received: number) => void, signal?: AbortSignal): Promise<string> {
  const limit = 8 * 1024 * 1024;
  if (file.size < 8 || file.size > limit ||
      !['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp'].includes(file.type))
    throw Error('IMAGE_FORMAT_OR_SIZE_UNSUPPORTED');
  const raw = new Uint8Array(await file.arrayBuffer());
  if (signal?.aborted) throw Error('UPLOAD_CANCELLED');
  const safeName = file.name && file.name.length <= 100 && !/[\\/\x00-\x1f]/.test(file.name)
    ? file.name : 'clipboard-image';
  const uploadId = text(obj(await request(hostId, 'web/image/start', {
    name: safeName, size: raw.byteLength, mime: file.type,
  })).uploadId);
  if (!uploadId) throw Error('IMAGE_UPLOAD_START_UNCONFIRMED');
  try {
    for (let offset = 0; offset < raw.byteLength;) {
      if (signal?.aborted) throw Error('UPLOAD_CANCELLED');
      const bytes = raw.subarray(offset, offset + 48 * 1024);
      const received = Number(obj(await request(hostId, 'web/image/chunk',
        { uploadId, offset, data: btoa(String.fromCharCode(...bytes)) }, 30_000)).received);
      if (received !== offset + bytes.byteLength) throw Error('IMAGE_UPLOAD_OFFSET_MISMATCH');
      offset = received;
      onProgress(offset);
    }
    if (signal?.aborted) throw Error('UPLOAD_CANCELLED');
    const path = text(obj(await request(hostId, 'web/image/finish', { uploadId })).path);
    if (!path) throw Error('IMAGE_UPLOAD_FINISH_UNCONFIRMED');
    if (signal?.aborted) throw Error('UPLOAD_CANCELLED');
    return path;
  } catch (error) {
    // Cancellation is limited to the original socket's upload capability.
    void request(hostId, 'web/image/cancel', { uploadId }, 3000).catch(() => undefined);
    throw error;
  }
}

export async function prepareCodexAttachments(owner: AttachmentOwner, files: File[], documents: File[],
  request: DocumentRpc, options: AttachmentOptions): Promise<PreparedAttachments> {
  const imagePaths: string[] = [], uploadedDocuments: UploadedDocument[] = [];
  const total = [...documents, ...files].reduce((size, file) => size + file.size, 0);
  let received = 0;
  const check = () => { if (options.signal?.aborted) throw Error('UPLOAD_CANCELLED'); };
  for (const file of documents) {
    check();
    uploadedDocuments.push(await uploadDocument(owner.hostId, file, request, options.signal,
      offset => options.onUploadProgress?.(received + offset, total)));
    received += file.size;
  }
  for (const file of files) {
    check();
    imagePaths.push(await uploadImage(owner.hostId, file, request,
      offset => options.onUploadProgress?.(received + offset, total), options.signal));
    received += file.size;
  }
  check();
  return { ...owner, imagePaths, uploadedDocuments };
}
