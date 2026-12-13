import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSidebarPins } from '../src/sidebarPins.ts';

test('shared pins keep host and type identity without trusting browser cache', () => {
  const valid = { revision: 3, items: [
    { type: 'project', hostId: '6v', backend: 'codex', id: 'project-1' },
    { type: 'thread', hostId: 'noha', backend: 'codex', id: 'thread-1' },
  ] };
  assert.deepEqual(parseSidebarPins(valid), valid);
  const duplicate={...valid.items[0],backend:'dsh'};
  assert.equal(parseSidebarPins({...valid,items:[valid.items[0],duplicate]}).items.length,2);
  assert.throws(()=>parseSidebarPins({...valid,items:[valid.items[0],valid.items[0]]}),/INVALID_PINS/);
  assert.throws(() => parseSidebarPins({ revision: 0, items: [
    { ...valid.items[0], hostId: 'all' },
  ] }), /INVALID_PINS/);
  assert.throws(() => parseSidebarPins({ revision: -1, items: [] }), /INVALID_PINS/);
});

test('only native project and thread pins are accepted', () => {
  assert.throws(() => parseSidebarPins({revision: 0, items: [{type: 'unknown', hostId: 'noha', backend: 'codex', id: 'wb-1'}]}), /INVALID_PINS/);
});
