import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('archived conversation rows omit the quick archive action, retaining the menu action', () => {
  const ui = readFileSync(new URL('../src/DesktopApp.tsx', import.meta.url), 'utf8');
  assert.match(ui, /\{!item\.archived && <button className="row-archive"/);
  assert.match(ui, /item\.archived \? ' is-archived' : ''/);
  assert.match(ui, /contextOption\(contextThread\.archived \?/);
  assert.match(ui, /actionForCurrent\('archive'\)/);
});