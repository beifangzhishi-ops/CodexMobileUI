import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import WebSocket from 'ws';

const root = resolve(import.meta.dirname, '../..');
const webRoot = resolve(root, 'web');
const tempRoot = resolve(root, '.tmp');
await mkdir(tempRoot, { recursive: true });
const runId = randomUUID();
const profileDir = resolve(tempRoot, `chromium-acceptance-${runId}`);
const screenshotDir = resolve(tempRoot, `chromium-acceptance-${runId}-screenshots`);
await mkdir(profileDir, { recursive: true });
await mkdir(screenshotDir, { recursive: true });

async function freePort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => server.listen(0, '127.0.0.1', resolveListen).once('error', reject));
  const { port } = server.address();
  await new Promise((resolveClose) => server.close(resolveClose));
  return port;
}

async function waitUntil(check, label, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try { last = await check(); if (last) return last; } catch { /* Wait for navigation/React mount. */ }
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
  throw Error(`Timed out waiting for ${label}; last value: ${JSON.stringify(last)}`);
}

class DevTools {
  #nextId = 1;
  #pending = new Map();
  #socket;
  #events = new Map();
  constructor(socket) {
    this.#socket = socket;
    socket.on('message', (data) => {
      const message = JSON.parse(String(data));
      if (message.id) {
        const pending = this.#pending.get(message.id);
        if (pending) {
          this.#pending.delete(message.id);
          if (message.error) pending.reject(Error(message.error.message));
          else pending.resolve(message.result);
        }
      } else if (message.method) {
        for (const listener of this.#events.get(message.method) ?? []) listener(message.params);
      }
    });
  }
  on(method, listener) {
    const listeners = this.#events.get(method) ?? new Set();
    listeners.add(listener); this.#events.set(method, listeners);
  }
  command(method, params = {}) {
    const id = this.#nextId++;
    return new Promise((resolveCommand, reject) => {
      this.#pending.set(id, { resolve: resolveCommand, reject });
      this.#socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const result = await this.command('Runtime.evaluate', {
      expression, awaitPromise: true, returnByValue: true, userGesture: true,
    });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.text);
    return result.result.value;
  }
  close() { this.#socket.close(); }
}

let vite;
let chrome;
const browserErrors = [];
try {
  const webPort = await freePort();
  vite = spawn(process.execPath, [resolve(webRoot, 'node_modules/vite/bin/vite.js'),
    '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {
    cwd: webRoot, windowsHide: true, stdio: 'ignore',
  });
  await waitUntil(async () => {
    const response = await fetch(`http://127.0.0.1:${webPort}/tests/fixtures/project-thread-preview.chromium.html`);
    return response.ok;
  }, 'Vite fixture server');

  const chromePaths = [
    resolve(process.env.ProgramW6432 ?? 'C:\\Program Files', 'Google/Chrome/Application/chrome.exe'),
    resolve(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
  ];
  const chromePath = chromePaths.find((path) => existsSync(path));
  if (!chromePath) throw Error('Google Chrome or Microsoft Edge was not found.');
  chrome = spawn(chromePath, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run',
    '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, 'about:blank',
  ], { windowsHide: true, stdio: 'ignore' });
  const activePortFile = resolve(profileDir, 'DevToolsActivePort');
  const activePort = await waitUntil(async () => {
    if (!existsSync(activePortFile)) return null;
    return (await readFile(activePortFile, 'utf8')).split(/\r?\n/)[0];
  }, 'Chrome DevTools endpoint');
  const debuggerBase = `http://127.0.0.1:${activePort}`;
  async function page(url, initSource) {
    const response = await fetch(`${debuggerBase}/json/new?${encodeURIComponent('about:blank')}`, { method: 'PUT' });
    if (!response.ok) throw Error(`Chrome could not create a page: ${response.status}`);
    const target = await response.json();
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolveOpen, reject) => { socket.once('open', resolveOpen); socket.once('error', reject); });
    const devtools = new DevTools(socket);
    devtools.on('Runtime.exceptionThrown', (event) => browserErrors.push(event.exceptionDetails?.text ?? 'Runtime exception'));
    await devtools.command('Page.enable');
    await devtools.command('Runtime.enable');
    if (initSource) await devtools.command('Page.addScriptToEvaluateOnNewDocument', { source: initSource });
    await devtools.command('Page.navigate', { url });
    await waitUntil(() => devtools.evaluate('document.readyState === "complete"'), `page load ${url}`);
    return devtools;
  }
  async function click(devtools, selector) {
    await devtools.evaluate(`(() => { const element = document.querySelector(${JSON.stringify(selector)}); if (!element) throw new Error('Missing ${selector}'); element.click(); return true; })()`);
  }
  async function screenshot(devtools, path) {
    const result = await devtools.command('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    await writeFile(path, Buffer.from(result.data, 'base64'));
  }
  async function projectState(devtools, key) {
    return devtools.evaluate(`(() => { const project = document.querySelector('[data-project="${key}"]'); return {
      rows: project?.querySelectorAll('.conversation-row').length ?? -1,
      more: Boolean(project?.querySelector('.project-thread-toggle')),
      expanded: project?.querySelector('.project-disclosure')?.getAttribute('aria-expanded'),
      activeThread: document.querySelector('.sidebar')?.dataset.activeThread,
      listLoads: document.querySelector('.sidebar')?.dataset.listLoads,
    }; })()`);
  }

  const projectPage = await page(`http://127.0.0.1:${webPort}/tests/fixtures/project-thread-preview.chromium.html`);
  try {
    await waitUntil(async () => (await projectState(projectPage, '6v:project-1')).expanded !== null,
      'project fixture render');
    await click(projectPage, '[data-project="6v:project-1"] .project-disclosure');
    assert.equal((await projectState(projectPage, '6v:project-1')).rows, 5);
    await click(projectPage, '[data-project="6v:project-1"] .project-thread-toggle');
    assert.equal((await projectState(projectPage, '6v:project-1')).rows, 15);
    assert.equal((await projectState(projectPage, '6v:project-1')).more, true);
    await click(projectPage, '[data-project="6v:project-1"] .project-thread-toggle');
    assert.deepEqual(await projectState(projectPage, '6v:project-1'), {
      rows: 23, more: false, expanded: 'true', activeThread: 'initial-thread', listLoads: '1',
    });
    await click(projectPage, '[data-project="6v:project-2"] .project-name');
    await click(projectPage, '[data-project="6v:project-2"] .project-thread-toggle');
    assert.equal((await projectState(projectPage, '6v:project-2')).rows, 15);
    await click(projectPage, '[data-project="6v:project-1"] .project-name');
    await click(projectPage, '[data-project="6v:project-1"] .project-disclosure');
    assert.equal((await projectState(projectPage, '6v:project-1')).rows, 5, 'reopening resets to the first five');
    assert.equal((await projectState(projectPage, '6v:project-2')).rows, 15, 'another project keeps its own limit');
    await click(projectPage, '[data-project="noha:project-1"] .project-disclosure');
    assert.equal((await projectState(projectPage, 'noha:project-1')).rows, 5, 'same project ID on another host is independent');
    assert.equal((await projectState(projectPage, '6v:project-1')).activeThread, 'initial-thread', 'project headers do not navigate');
    assert.equal((await projectState(projectPage, '6v:project-1')).listLoads, '1', 'local paging does not fetch more native rows');
    await screenshot(projectPage, resolve(screenshotDir, 'project-desktop.png'));
    await projectPage.command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    const projectNarrow = await projectPage.evaluate('({width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth})');
    assert.ok(projectNarrow.scrollWidth <= projectNarrow.width, `project narrow view overflow: ${JSON.stringify(projectNarrow)}`);
    await screenshot(projectPage, resolve(screenshotDir, 'project-narrow.png'));
  } finally { projectPage.close(); }

  const workbenchPage = await page(`http://127.0.0.1:${webPort}/tests/fixtures/workbench.chromium.html`);
  try {
    await waitUntil(()=>workbenchPage.evaluate('document.querySelectorAll(".workbench-member").length === 4'),'workbench settings');
    await workbenchPage.command('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
    const dimensions=await workbenchPage.evaluate('({width:document.documentElement.clientWidth,scrollWidth:document.documentElement.scrollWidth})');
    assert.ok(dimensions.scrollWidth<=dimensions.width,JSON.stringify(dimensions));
    await screenshot(workbenchPage,resolve(screenshotDir,'workbench-narrow.png'));
    await workbenchPage.evaluate('document.querySelector(".workbench-rule").scrollIntoView({block:"start"}); document.querySelector(".workbench-rule details").open=true; true');
    await screenshot(workbenchPage,resolve(screenshotDir,'workbench-conflict-narrow.png'));
    await click(workbenchPage,'.workbench-rule details button');
    assert.equal(await workbenchPage.evaluate('document.querySelector(".workbench-rule textarea").value'), '# Rule A\nBuild on 6v.');
    await click(workbenchPage,'.workbench-rule footer button:last-child');
    await waitUntil(()=>workbenchPage.evaluate('document.querySelector(".workbench-rule footer button:last-child").disabled'),'workbench conflict save');
    await workbenchPage.command('Emulation.setDeviceMetricsOverride',{width:1280,height:900,deviceScaleFactor:1,mobile:false});
    await screenshot(workbenchPage,resolve(screenshotDir,'workbench-desktop.png'));
  } finally {workbenchPage.close();}

  const createPage=await page(`http://127.0.0.1:${webPort}/tests/fixtures/workbench.chromium.html?create`);
  try{
    await waitUntil(()=>createPage.evaluate('!!document.querySelector(".workbench-create")'),'workbench creation');
    const get=expression=>createPage.evaluate(expression);
    assert.equal(await get('document.querySelector(".workbench-create footer button:last-child").disabled'),true);
    assert.equal(await get('document.querySelector(".workbench-create input").disabled'),true);
    assert.equal(await get('document.querySelectorAll(".workbench-create select").length'),0,'harness is part of the project choice');
    assert.equal(await get('document.querySelectorAll(".workbench-picker-option").length'),0,'closed picker renders no options');
    const options=()=>get('Array.from(document.querySelectorAll(".workbench-picker-option")).map(o=>({key:JSON.parse(o.dataset.projectKey),label:o.textContent}))');
    await click(createPage,'.workbench-picker-toggle');
    await waitUntil(()=>get('document.querySelectorAll(".workbench-picker-option").length===5'),'initial page');
    assert.deepEqual((await options()).map(o=>o.key),[['noha','d','dsh'],['6v','c','codex'],['6v','a','dsh'],['6v','c','dsh'],['noha','d','codex']]);
    await click(createPage,'.workbench-picker-more');
    await waitUntil(()=>get('document.querySelectorAll(".workbench-picker-option").length===7'),'more projects');
    assert.ok((await options()).every(o=>o.label.includes(o.key[2]==='dsh'?'DSH':'Codex')));
    await click(createPage,'.workbench-picker-option:nth-child(2)');
    await waitUntil(()=>get('document.querySelector(".workbench-create input").value==="Existing Alpha"'),'automatic name');
    await click(createPage,'.workbench-picker-toggle');
    await click(createPage,'.workbench-picker-option:first-child');
    await waitUntil(()=>get('document.querySelector(".workbench-create input").value==="Existing Beta"'),'automatic name follows selection');
    await get(`(()=>{const el=document.querySelector(".workbench-create input");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(el,"Renamed Beta");el.dispatchEvent(new Event("input",{bubbles:true}));return true})()`);
    await waitUntil(()=>get('document.querySelector(".workbench-create input").value==="Renamed Beta"'),'editable name');
    await createPage.command('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
    const dimensions=await get('({width:document.documentElement.clientWidth,scrollWidth:document.documentElement.scrollWidth})');
    assert.ok(dimensions.scrollWidth<=dimensions.width,JSON.stringify(dimensions));
    await screenshot(createPage,resolve(screenshotDir,'workbench-create-narrow.png'));
    await click(createPage,'.workbench-create footer button:last-child');
    await waitUntil(()=>get('!!document.querySelector("#created-workbench").dataset.id'),'workbench creation acknowledgement');
    const body=JSON.parse(await get('document.querySelector("#created-workbench").textContent'));
    assert.equal(body.project.name,'Renamed Beta');
    assert.deepEqual(body.project.members,[{hostId:'noha',projectId:'d',backends:['dsh']}]);
    assert.equal(body.project.defaultTarget,JSON.stringify(['noha','d','dsh']));
  }finally{createPage.close();}

  const associationPage=await page(`http://127.0.0.1:${webPort}/tests/fixtures/workbench.chromium.html?associate`);
  try{
    await waitUntil(()=>associationPage.evaluate('!!document.querySelector(".workbench-add-member")'),'workbench association');
    const get=expression=>associationPage.evaluate(expression);
    await click(associationPage,'.workbench-picker-toggle');
    const choices=await get('Array.from(document.querySelectorAll(".workbench-picker-option")).map(o=>JSON.parse(o.dataset.projectKey))');
    assert.deepEqual(choices,[['6v','a','dsh'],['noha','b','codex']]);
    assert.equal(await get('document.querySelector(".workbench-add-member").disabled'),true);
    await click(associationPage,'.workbench-picker-option:first-child');
    await click(associationPage,'.workbench-add-member');
    await waitUntil(()=>get('document.querySelectorAll(".workbench-member").length===2'),'same native project other harness linked');
    assert.equal(await get('document.querySelector("#association-result").dataset.successes'),'0','no success notification for unsaved draft');
    await click(associationPage,'.workbench-picker-toggle');
    assert.deepEqual(await get('Array.from(document.querySelectorAll(".workbench-picker-option")).map(o=>JSON.parse(o.dataset.projectKey))'),[['noha','b','codex']]);
    await click(associationPage,'.workbench-picker-toggle');
    await click(associationPage,'.shared-settings footer button:last-child');
    await waitUntil(()=>get('!!document.querySelector("#association-result").textContent'),'association saved');
    await waitUntil(()=>get('document.querySelector("#association-result").dataset.successes==="1"'),'success notification after association saved');
    const body=JSON.parse(await get('document.querySelector("#association-result").textContent'));
    assert.deepEqual(body.project.members,[{hostId:'6v',projectId:'a',backends:['codex','dsh']}]);
  }finally{associationPage.close();}

  const membersPage=await page(`http://127.0.0.1:${webPort}/tests/fixtures/workbench.chromium.html?members`);
  try{
    await waitUntil(()=>membersPage.evaluate('document.querySelectorAll(".workbench-member").length===5'),'first member page');
    const keys=()=>membersPage.evaluate('Array.from(document.querySelectorAll(".workbench-member")).map(o=>JSON.parse(o.dataset.projectKey)[1])');
    assert.deepEqual(await keys(),['member-7','member-6','member-5','member-4','member-3']);
    await membersPage.command('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
    assert.equal(await membersPage.evaluate('Array.from(document.querySelectorAll(".workbench-member span")).every(el=>getComputedStyle(el).whiteSpace==="nowrap"&&getComputedStyle(el).fontSize==="12px")'),true);
    await screenshot(membersPage,resolve(screenshotDir,'workbench-members-compact.png'));
    await click(membersPage,'.workbench-member-more');
    await waitUntil(()=>membersPage.evaluate('document.querySelectorAll(".workbench-member").length===8'),'more linked projects');
    assert.deepEqual(await keys(),['member-7','member-6','member-5','member-4','member-3','member-2','member-1','member-0']);
  }finally{membersPage.close();}

  const activityPage = await page(`http://127.0.0.1:${webPort}/tests/fixtures/subagent-activity.chromium.html`);
  try {
    const status = () => activityPage.evaluate(`document.querySelector('.subagent-lifecycle')?.textContent ?? ''`);
    await waitUntil(async () => (await status()).includes('运行中'), 'active child activity');
    assert.equal(await activityPage.evaluate(`document.querySelector('[data-testid="parent-turn"] .subagent-feed') !== null`), true,
      'activity feed must render inside the current parent turn');
    assert.equal(await activityPage.evaluate(`document.querySelector('.subagent-history') === null`), true, 'child starts collapsed');
    await click(activityPage, '.subagent-feed-toggle');
    await activityPage.evaluate('window.fixture.emitActivity(30)');
    const bottom = () => activityPage.evaluate(`(() => { const el = document.querySelector('.subagent-history'); return el && el.scrollHeight - el.clientHeight - el.scrollTop <= 2; })()`);
    await waitUntil(() => activityPage.evaluate(`document.querySelector('.subagent-history-content')?.textContent.includes('live activity 30')`), 'native child activity appended');
    await waitUntil(bottom, 'child auto follows latest');
    await activityPage.evaluate(`document.querySelector('.subagent-history').scrollTop = 0`);
    await waitUntil(() => activityPage.evaluate(`document.querySelector('.subagent-jump-latest') !== null`), 'jump shown when reading older child activity');
    await activityPage.evaluate('window.fixture.emitActivity(1)');
    await waitUntil(() => activityPage.evaluate(`document.querySelector('.subagent-history-content')?.textContent.includes('live activity 31')`), 'child keeps streaming while scrolled up');
    assert.equal(await activityPage.evaluate(`document.querySelector('.subagent-history').scrollTop`), 0);
    await click(activityPage, '.subagent-jump-latest');
    await waitUntil(bottom, 'child jump resumes following');
    assert.equal(await activityPage.evaluate('window.fixture.collapseCount'), 0, 'initial collapsed state and opening do not jump outer chat');
    await click(activityPage, '.subagent-feed-toggle');
    await waitUntil(() => activityPage.evaluate('window.fixture.collapseCount === 1 && !document.querySelector(".subagent-history")'), 'closing requests outer chat follow after collapse');
    await click(activityPage, '.subagent-feed-toggle');
    await activityPage.evaluate('window.fixture.newInteraction()');
    await waitUntil(async () => await activityPage.evaluate(`document.querySelector('[data-testid="parent-turn"]')?.dataset.parentTurn === 'parent-turn-2'`),
      'parent turn advances');
    await waitUntil(async () => (await status()).includes('运行中'), 'new child interaction wakes activity', 9000);
    if (await activityPage.evaluate(`document.querySelector('.subagent-feed-toggle')?.getAttribute('aria-expanded') === 'false'`))
      await click(activityPage, '.subagent-feed-toggle');
    assert.equal(await activityPage.evaluate(`document.querySelector('[data-testid="parent-turn"] .subagent-feed') !== null && document.querySelector('[data-testid="parent-turn"] .subagent-feed').closest('.parent-turn')?.dataset.parentTurn === 'parent-turn-2'`), true,
      'new interaction is anchored in the current parent turn');
    const activityReads = await activityPage.evaluate('window.fixture.activityReads');
    assert.ok(activityReads.length >= 2);
    assert.ok(activityReads.every((read) => read.hostId === '6v' && read.parentId === 'parent-thread-fixture' && read.childId === 'child-thread-fixture'));
    assert.equal(await activityPage.evaluate(`document.querySelector('.assistant-completion')?.textContent.includes('父会话已完成回复')`), true);
    await screenshot(activityPage, resolve(screenshotDir, 'subagent-active-desktop.png'));
    await activityPage.command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    const activityNarrow = await activityPage.evaluate('({width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth, feed: document.querySelector(".subagent-feed")?.getBoundingClientRect().width})');
    assert.ok(activityNarrow.scrollWidth <= activityNarrow.width, `activity narrow view overflow: ${JSON.stringify(activityNarrow)}`);
    assert.ok(activityNarrow.feed <= activityNarrow.width);
    await screenshot(activityPage, resolve(screenshotDir, 'subagent-active-narrow.png'));
    await activityPage.evaluate('window.fixture.completeChild()');
    await waitUntil(async () => (await status()).includes('已完成'), 'terminal child snapshot');
    assert.equal(await activityPage.evaluate(`document.body.textContent.includes('子会话完成答复。')`), true);
    assert.equal(await activityPage.evaluate(`document.body.textContent.includes('思考摘要保留')`), true);
    assert.equal(await activityPage.evaluate(`document.querySelector('.assistant-completion')?.textContent.includes('父会话已完成回复')`), true);
    await click(activityPage, '.reasoning-toggle');
    assert.equal(await activityPage.evaluate(`document.body.textContent.includes('未在摘要中重写的思考过程。')`), true);
    await screenshot(activityPage, resolve(screenshotDir, 'subagent-terminal-narrow.png'));
  } finally { activityPage.close(); }

  const rosterFixture = function () {
    const roster = [{ id: '6v', displayName: '6v' }, { id: 'noha', displayName: 'noha' },
      { id: 'test-peer', displayName: 'Third workstation' }];
    const originalFetch = window.fetch.bind(window);
    window.fetch = (url, options) => {
      const path = new URL(String(url), location.href).pathname;
      if (path === '/api/hosts') return Promise.resolve(new Response(JSON.stringify({ primaryHostId: '6v', hosts: roster })));
      if (path === '/api/sidebar-pins' || path === '/api/thread-completions')
        return Promise.resolve(new Response(JSON.stringify({ revision: 0, items: [] })));
      return originalFetch(url, options);
    };
    const nativeSocket = window.WebSocket;
    window.fixtureHostConnections = [];
    window.WebSocket = new Proxy(nativeSocket, {
      construct(target, args) {
        const url = new URL(String(args[0]));
        if (url.pathname !== '/api/connect') return Reflect.construct(target, args);
        const host = url.searchParams.get('host');
        window.fixtureHostConnections.push(host);
        const fake = {
          readyState: 1,
          send(raw) {
            const msg = JSON.parse(raw);
            if (typeof msg.id === 'number') setTimeout(() => fake.onmessage?.({
              data: JSON.stringify({ id: msg.id, result: { data: [] } }),
            }), 0);
          },
          close() { fake.readyState = 3; },
        };
        setTimeout(() => fake.onmessage?.({ data: JSON.stringify({ type: 'ready' }) }), 0);
        return fake;
      },
    });
  };
  const rosterPage = await page('http://127.0.0.1:' + webPort + '/', '(' + rosterFixture.toString() + ')()');
  try {
    await rosterPage.command('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await waitUntil(() => rosterPage.evaluate("Array.from(document.querySelectorAll('.tree-host strong')).some(el => el.textContent === 'Third workstation')"), 'third host in real shared sidebar');
    assert.deepEqual(await rosterPage.evaluate('window.fixtureHostConnections.slice().sort()'), ['6v', 'noha', 'test-peer']);
    await click(rosterPage, '.composer-host-selector[data-popup-trigger]');
    await waitUntil(()=>rosterPage.evaluate("Array.from(document.querySelectorAll('.target-popover button')).some(el=>el.textContent.includes('Third workstation'))"),'host selection popup');
    await rosterPage.evaluate("Array.from(document.querySelectorAll('.target-popover button')).find(el => el.textContent.includes('Third workstation')).click()");
    await waitUntil(() => rosterPage.evaluate("document.querySelector('.composer-host-selector[data-popup-trigger]')?.textContent.includes('test-peer')"), 'third host composer selection');
    await screenshot(rosterPage, resolve(screenshotDir, 'multi-host-desktop.png'));
    await rosterPage.command('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await new Promise(resolveWait => setTimeout(resolveWait, 350));
    assert.ok(await rosterPage.evaluate('document.documentElement.scrollWidth <= document.documentElement.clientWidth'));
    await click(rosterPage, '.mobile-menu');
    await waitUntil(() => rosterPage.evaluate("document.querySelector('.sidebar-is-open') !== null"), 'mobile sidebar open');
    await new Promise(resolveWait => setTimeout(resolveWait, 350));
    assert.ok(await rosterPage.evaluate("Array.from(document.querySelectorAll('.tree-host strong')).some(el => el.textContent === 'Third workstation')"));
    await screenshot(rosterPage, resolve(screenshotDir, 'multi-host-narrow.png'));
  } finally { rosterPage.close(); }

  const pluginsPage=await page('http://127.0.0.1:'+webPort+'/tests/fixtures/plugin-manager.chromium.html');
  try{
    await pluginsPage.command('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
    await waitUntil(()=>pluginsPage.evaluate("document.querySelector('.plugin-manager-row')?.textContent.includes('Installed plugin')"),'installed plugins before market');
    await waitUntil(()=>pluginsPage.evaluate("window.fixturePluginCalls.some(x=>x.action==='listMarket')"),'market request in flight');
    assert.equal(await pluginsPage.evaluate("document.querySelectorAll('.plugin-manager-row').length"),1);
    assert.equal(await pluginsPage.evaluate("document.querySelector('.plugin-manager-row button').disabled"),false);
    await screenshot(pluginsPage,resolve(screenshotDir,'plugins-installed-first.png'));
    await pluginsPage.evaluate('window.fixtureReleaseMarket()');
    await waitUntil(()=>pluginsPage.evaluate("document.querySelectorAll('.plugin-manager-row').length===51"),'bounded market first page');
    await pluginsPage.evaluate("Array.from(document.querySelectorAll('.plugin-manager-header button')).at(-1).click()");
    await waitUntil(()=>pluginsPage.evaluate("document.querySelectorAll('.plugin-manager-row')[1]?.textContent.includes('Market plugin 50')"),'market next page');
    await pluginsPage.evaluate("(()=>{const i=document.querySelector('.plugin-manager input:not([type=checkbox])');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(i,'Market plugin 124');i.dispatchEvent(new Event('input',{bubbles:true}));})()");
    await waitUntil(()=>pluginsPage.evaluate("document.querySelectorAll('.plugin-manager-row').length===1&&document.querySelector('.plugin-manager-row')?.textContent.includes('Market plugin 124')"),'server search across pages');
    await screenshot(pluginsPage,resolve(screenshotDir,'plugins-search-narrow.png'));
    assert.ok(await pluginsPage.evaluate('document.documentElement.scrollWidth<=document.documentElement.clientWidth'));
  }finally{pluginsPage.close();}

  const timingPage = await page(`http://127.0.0.1:${webPort}/tests/fixtures/turn-timing.chromium.html`);
  try {
    await timingPage.command('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
    const labels = () => timingPage.evaluate(`(() => {
      const header = document.querySelector('.turn-activity-header')?.textContent ?? '';
      const thinking = document.querySelector('.thinking-row')?.textContent ?? '';
      return { header, thinking, elapsed: header.split(' · ').at(-1), bottom: thinking.split(' · ').at(-1)?.split(' ').slice(1).join(' ') };
    })()`);
    await waitUntil(async () => { const x = await labels(); return x.elapsed && x.elapsed === x.bottom; }, 'matching live clocks');
    const initial = await labels();
    assert.ok(initial.elapsed.startsWith('2'), JSON.stringify(initial));
    await timingPage.evaluate('window.advanceClock()');
    await waitUntil(async () => { const x = await labels(); return x.elapsed === x.bottom && x.elapsed !== initial.elapsed; }, 'matching clock after time jump');
    await screenshot(timingPage, resolve(screenshotDir,'turn-timing-live.png'));
    await timingPage.evaluate('window.completeTurn()');
    await waitUntil(async () => { const x = await labels(); return !x.thinking && x.header.includes('2') && x.header.includes('40'); }, 'fixed completed duration');
    const completed = await labels();
    await timingPage.evaluate('window.advanceClock()');
    await new Promise(r=>setTimeout(r,1100));
    assert.deepEqual(await labels(),completed);
  } finally { timingPage.close(); }

  assert.deepEqual(browserErrors, [], `Chromium runtime errors: ${browserErrors.join('; ')}`);
  console.log(`PASS: real Chromium project pagination and parent/child activity at desktop and 390px; screenshots: ${screenshotDir}`);
} finally {
  if (chrome && chrome.exitCode === null) chrome.kill();
  if (vite && vite.exitCode === null) vite.kill();
}
