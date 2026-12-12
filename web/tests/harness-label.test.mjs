import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('conversation lists keep titles clean and identify both harnesses beside the host', () => {
  const ui=readFileSync(new URL('../src/DesktopApp.tsx',import.meta.url),'utf8');
  const metadata=ui.match(/className="conversation-host"[^<]*\{item.hostId\} \u00b7 \{isDshSession\(item.id\) \? 'DSH' : 'Codex'}/g);
  assert.equal(metadata?.length,2);
  assert.doesNotMatch(ui,/showHost/);
  assert.match(ui,/className="project-metadata"/);
  assert.match(ui,/className="flat-projects"/);
  assert.doesNotMatch(ui,/tree-host/);
  assert.match(ui,/conversationRow\(item, true, 'project'\)/);
  assert.match(ui,/children, onNew: \(\) => launchProject\(project\) }/);
  assert.doesNotMatch(ui,/isDshSession\(item.id\)\s*\?\s*'DSH \? '/);
  assert.match(ui,/<strong>\{item.title\}<\/strong>/);
  const css=readFileSync(new URL('../src/desktop.css',import.meta.url),'utf8');
  assert.match(css,/\.conversation-host \{[^}]*white-space: nowrap/);
});
