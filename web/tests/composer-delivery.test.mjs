import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyDeliveryFailure } from '../src/useComposerDelivery.ts';

test('delivery distinguishes rejection, cancellation and ambiguous native acceptance',()=>{
  for(const reason of ['PATH_AMBIGUOUS','NEXT_PERMISSION_UNCONFIRMED','QUOTA_GUARD_PAUSED','PROJECT_AGENT_MISMATCH','DSH_MESSAGE_INVALID']){
    assert.equal(classifyDeliveryFailure(Error(reason),false).kind,'rejected');
  }
  assert.equal(classifyDeliveryFailure(Error('UPLOAD_CANCELLED'),true).kind,'rejected');
  for(const reason of ['DSH_REQUEST_UNCONFIRMED','DSH_CONNECTION_LOST','SEND_UNCONFIRMED','RPC_TIMEOUT']){
    assert.equal(classifyDeliveryFailure(Error(reason),false).kind,'uncertain');
  }
  assert.equal(classifyDeliveryFailure(Error('sensitive unexpected details'),false).notice.includes('sensitive'),false);
});
