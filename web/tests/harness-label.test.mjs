import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('conversation lists keep titles clean and identify both harnesses beside the host', () => {
  const ui=readFileSync(new URL('../src/DesktopApp.tsx',import.meta.url),'utf8');
  const metadata=ui.match(/className="conversation-host"[^<]*\{showHost && <>{item.hostId} [^<]+<\/>}\{isDshSession\(item.id\) \? 'DSH' : 'Codex'}/g);
  assert.equal(metadata?.length,2);
  assert.match(ui,/showHost = !nested/);
  assert.match(ui,/conversationRow\(item, true, 'project', showHost\)/);
  assert.match(ui,/children, onNew: \(\) => startWorkbench\(p\), showHost: true/);
  assert.match(ui,/children, onNew: \(\) => launchIndependentProject\(project\), showHost: false/);
  assert.doesNotMatch(ui,/isDshSession\(item.id\)\s*\?\s*'DSH \? '/);
  assert.match(ui,/<strong>\{item.title\}<\/strong>/);
  const css=readFileSync(new URL('../src/desktop.css',import.meta.url),'utf8');
  assert.match(css,/\.conversation-host \{[^}]*white-space: nowrap/);
});
