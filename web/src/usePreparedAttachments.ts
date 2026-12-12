import { useEffect, useMemo, useState } from 'react';
import type { HostId } from './types';
import { attachmentOwnerMatches, type AttachmentOptions, type PreparedAttachments } from './attachmentPreparation';

type FileEntry = { file: File };
type Prepare = (host: HostId, images: File[], documents: File[], options: AttachmentOptions) => Promise<PreparedAttachments>;
type Target = { host: HostId; connectionId: number; images: readonly FileEntry[]; documents: readonly FileEntry[]; attempt: number };
type State = { target: Target; phase: 'uploading' | 'failed'; progress: number } |
  { target: Target; phase: 'ready'; result: PreparedAttachments };

/** Draft attachments belong to one target and one acknowledged connection. */
export function usePreparedAttachments({ host, connectionId, enabled, images, documents, prepare }: {
  host: HostId; connectionId?: number; enabled: boolean;
  images: readonly FileEntry[]; documents: readonly FileEntry[]; prepare: Prepare;
}) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<State | null>(null);
  const target = useMemo<Target | null>(() => enabled && connectionId !== undefined && images.length + documents.length > 0
    ? { host, connectionId, images, documents, attempt } : null,
  [host, connectionId, enabled, images, documents, attempt]);
  useEffect(() => {
    if (!target) { setState(null); return; }
    const controller = new AbortController();
    setState({ target, phase: 'uploading', progress: 0 });
    void prepare(target.host, target.images.map(({ file }) => file), target.documents.map(({ file }) => file), {
      signal: controller.signal,
      onUploadProgress: (received, total) => {
        if (!controller.signal.aborted) setState({ target, phase: 'uploading', progress: Math.round(100 * received / total) });
      },
    }).then(result => {
      if (controller.signal.aborted) return;
      if (!attachmentOwnerMatches(result, target.host, target.connectionId)) {
        setState({ target, phase: 'failed', progress: 0 }); return;
      }
      setState({ target, phase: 'ready', result });
    }, () => {
      if (!controller.signal.aborted) setState({ target, phase: 'failed', progress: 0 });
    });
    return () => controller.abort();
  }, [target, prepare]);
  const current = state?.target === target ? state : null;
  return {
    readyAttachments: current?.phase === 'ready' ? current.result : undefined,
    preparingProgress: current?.phase === 'uploading' ? current.progress : null,
    preparingFailed: current?.phase === 'failed',
    retryUpload: () => setAttempt(value => value + 1),
  };
}
