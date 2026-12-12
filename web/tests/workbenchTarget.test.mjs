import { test } from 'node:test';
import assert from 'node:assert/strict';
import { preferredWorkbenchTarget } from '../src/workbenchTarget.ts';

const codex = JSON.stringify(['6v', 'project-a', 'codex']);
const dsh = JSON.stringify(['noha', 'project-b', 'dsh']);
const targets = [codex, dsh];

test('workbench starts directly with its last selected full execution target', () => {
  assert.equal(preferredWorkbenchTarget(targets, dsh, codex, new Map([[codex, 100]])), dsh);
  assert.equal(preferredWorkbenchTarget(targets, codex, dsh, new Map([[dsh, 100]])), codex);
});

test('without a saved selection, the latest linked conversation determines the target', () => {
  assert.equal(preferredWorkbenchTarget(targets, undefined, codex, new Map([[codex, 10], [dsh, 20], ['unlinked', 999]])), dsh);
});

test('removed targets fall back to linked history, configured default, then first member', () => {
  assert.equal(preferredWorkbenchTarget([codex], dsh, dsh, new Map([[dsh, 20]])), codex);
  assert.equal(preferredWorkbenchTarget(targets, 'unlinked', dsh, new Map()), dsh);
  assert.equal(preferredWorkbenchTarget(targets, undefined, null, new Map()), codex);
  assert.equal(preferredWorkbenchTarget([], dsh, codex, new Map()), undefined);
});
