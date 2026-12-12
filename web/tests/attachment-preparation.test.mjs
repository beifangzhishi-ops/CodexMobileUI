import test from 'node:test';
import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import { attachmentOwnerMatches, prepareCodexAttachments } from '../src/attachmentPreparation.ts';

test('prepared attachments are valid only for their owning host and connection', async () => {
  const owner = { hostId: '6v', connectionId: 7 };
  const file = new File([new Uint8Array(100000)], 'image.png', { type: 'image/png' });
  const progress = [], calls = [];
  const prepared = await prepareCodexAttachments(owner, [file], [], async (host, method, params) => {
    assert.equal(host, owner.hostId);
    calls.push(method);
    if (method === 'web/image/start') return { uploadId: 'upload-1' };
    if (method === 'web/image/chunk') return { received: params.offset + Buffer.from(params.data, 'base64').length };
    if (method === 'web/image/finish') return { path: 'C:\\uploads\\image.png' };
    assert.fail(method);
  }, { onUploadProgress: (received, total) => progress.push([received, total]) });
  assert.deepEqual(prepared, { ...owner, imagePaths: ['C:\\uploads\\image.png'], uploadedDocuments: [] });
  assert.deepEqual(calls, ['web/image/start', 'web/image/chunk', 'web/image/chunk', 'web/image/chunk', 'web/image/finish']);
  assert.deepEqual(progress.at(-1), [file.size, file.size]);
  assert.equal(attachmentOwnerMatches(prepared, '6v', 7), true);
  assert.equal(attachmentOwnerMatches(prepared, '6v', 8), false);
  assert.equal(attachmentOwnerMatches(prepared, 'noha', 7), false);
  assert.equal(attachmentOwnerMatches(prepared, '6v', undefined), false);
});

test('an interrupted upload cannot produce a ready batch', async () => {
  const controller = new AbortController(), calls = [];
  const file = new File([new Uint8Array(100000)], 'image.png', { type: 'image/png' });
  await assert.rejects(prepareCodexAttachments({ hostId: '6v', connectionId: 1 }, [file], [], async (_host, method, params) => {
    calls.push(method);
    if (method === 'web/image/start') return { uploadId: 'upload-1' };
    if (method === 'web/image/chunk') { controller.abort(); return { received: params.offset + Buffer.from(params.data, 'base64').length }; }
    if (method === 'web/image/cancel') return {};
    assert.fail(method);
  }, { signal: controller.signal }), /UPLOAD_CANCELLED/);
  assert.deepEqual(calls, ['web/image/start', 'web/image/chunk', 'web/image/cancel']);
});
