import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { requiredFiles, readRuntime, selectRuntime, prepareRuntime, runtimeStatus, cleanupRuntimes } from "../scripts/mobile-runtime.js";

function fixture(t) {
  const tempParent = path.resolve(".state", "mobile-runtime-tests");
  fs.mkdirSync(tempParent, { recursive: true });
  const root = fs.mkdtempSync(path.join(tempParent, "runtime-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), tempParent);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const make = (name, version, modified) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    for (const file of requiredFiles) fs.writeFileSync(path.join(dir, file), `${version}:${file}`);
    const executable = path.join(dir, "codex.exe");
    fs.utimesSync(executable, modified, modified);
    return executable;
  };
  return { root, make, cache: path.join(root, "独立副本") };
}

test("仅选择自动发现的最新完整 Desktop 内核，缺文件时不采用其他来源", (t) => {
  const { make } = fixture(t);
  const older = make("旧桌面", "v1", 1000);
  const newer = make("新桌面", "v2", 2000);
  const broken = make("不完整版本", "v3", 3000);
  const olderCache = make("desktop-cache", "v4", 500);
  fs.unlinkSync(path.join(path.dirname(broken), "codex-code-mode-host.exe"));
  const result = selectRuntime({ desktop: [older, broken, newer, olderCache] });
  assert.equal(result.selected.executable, newer);
  assert.match(result.rejected[0].reason, /codex-code-mode-host/);
  assert.equal(selectRuntime({ desktop: [broken] }).selected, null);
  assert.equal(selectRuntime({ desktop: [] }).selected, null);
});

test("桌面清理源工具后独立副本仍完整，重复准备可复用", (t) => {
  const { root, make, cache } = fixture(t);
  const source = make("桌面源", "v1", 1000);
  const selected = readRuntime(source);
  const saved = prepareRuntime(selected, cache);
  assert.equal(prepareRuntime(selected, cache).executable, saved.executable);
  const sourceDirectory = path.dirname(source);
  assert.equal(path.dirname(sourceDirectory), root);
  fs.rmSync(sourceDirectory, { recursive: true });
  assert.deepEqual(readRuntime(saved.executable).missing, []);
  assert.equal(readRuntime(saved.executable).fingerprint, selected.fingerprint);
  assert.equal(runtimeStatus(null, saved.executable, cache).managed, true);
});

test("新版使用不同目录，保留正在使用的旧副本并报告更新", (t) => {
  const { make, cache } = fixture(t);
  const old = prepareRuntime(readRuntime(make("旧源", "v1", 1000)), cache);
  const latest = readRuntime(make("新源", "v2", 2000));
  const status = runtimeStatus(latest, old.executable, cache);
  assert.equal(status.updateAvailable, true);
  const next = prepareRuntime(latest, cache);
  assert.notEqual(old.executable, next.executable);
  assert.equal(readRuntime(old.executable).fingerprint, old.fingerprint);
  assert.equal(runtimeStatus(latest, next.executable, cache).updateAvailable, false);
});

test("复制期间源内容变化时拒绝发布，临时文件清理完成", (t) => {
  const { make, cache } = fixture(t);
  const source = make("源", "v1", 1000);
  const selected = readRuntime(source);
  fs.writeFileSync(path.join(path.dirname(source), "codex-code-mode-host.exe"), "已变化");
  assert.throws(() => prepareRuntime(selected, cache), /源运行时发生变化/);
  assert.deepEqual(fs.readdirSync(cache), []);
});

test("副本损坏时报告错误，保留原文件且不覆盖运行中的程序", (t) => {
  const { make, cache } = fixture(t);
  const selected = readRuntime(make("源", "v1", 1000));
  const saved = prepareRuntime(selected, cache);
  const helper = path.join(path.dirname(saved.executable), "codex-code-mode-host.exe");
  fs.writeFileSync(helper, "损坏");
  assert.equal(runtimeStatus(selected, saved.executable, cache).integrityError, true);
  assert.throws(() => prepareRuntime(selected, cache), /校验失败/);
  assert.equal(fs.readFileSync(helper, "utf8"), "损坏");
  fs.unlinkSync(helper);
  assert.deepEqual(runtimeStatus(selected, saved.executable, cache).active.missing, ["codex-code-mode-host.exe"]);
});

test("没有完整运行时时明确失败，空工具文件也不能使用", (t) => {
  const { make, cache } = fixture(t);
  const source = make("源", "v1", 1000);
  fs.writeFileSync(path.join(path.dirname(source), "codex-command-runner.exe"), "");
  const result = selectRuntime({ desktop: [source] });
  assert.equal(result.selected, null);
  assert.throws(() => prepareRuntime(result.selected, cache), /未发现完整/);
  assert.equal(fs.existsSync(cache), false);
});

test("Windows 短暂占用新副本时重试目录改名", (t) => {
  const { make, cache } = fixture(t);
  const selected = readRuntime(make("源", "v1", 1000));
  const originalRename = fs.renameSync;
  let attempts = 0;
  t.mock.method(fs, "renameSync", (...args) => {
    if (attempts++ === 0) throw Object.assign(new Error("临时占用"), { code: "EPERM" });
    return originalRename(...args);
  });
  const saved = prepareRuntime(selected, cache);
  assert.equal(attempts, 2);
  assert.equal(readRuntime(saved.executable).fingerprint, selected.fingerprint);
});

test("清理仅移除未使用的私有旧副本，保留当前内核和旧版子进程", (t) => {
  const { make, cache } = fixture(t);
  const old = prepareRuntime(readRuntime(make("旧源", "v1", 1000)), cache);
  const busy = prepareRuntime(readRuntime(make("占用源", "v2", 2000)), cache);
  const current = prepareRuntime(readRuntime(make("新源", "v3", 3000)), cache);
  const unrelated = make("桌面", "desktop", 4000);
  const helper = path.join(path.dirname(busy.executable), "codex-command-runner.exe");
  assert.deepEqual(cleanupRuntimes(cache, current.executable, [current.executable, helper, unrelated]),
    { removed: 1, retained: 0, failed: 0 });
  assert.equal(fs.existsSync(path.dirname(old.executable)), false);
  assert.equal(readRuntime(busy.executable).fingerprint, busy.fingerprint);
  assert.equal(readRuntime(current.executable).fingerprint, current.fingerprint);
  assert.equal(fs.existsSync(unrelated), true);
  assert.equal(cleanupRuntimes(cache, current.executable, [current.executable]).removed, 1);
});

test("进程快照不完整、未知目录、额外文件和目录链接不会被删除", (t) => {
  const { make, cache } = fixture(t);
  const old = prepareRuntime(readRuntime(make("旧源", "v1", 1000)), cache);
  const current = prepareRuntime(readRuntime(make("新源", "v2", 2000)), cache);
  assert.throws(() => cleanupRuntimes(cache, current.executable, []), /process snapshot/);
  assert.throws(() => cleanupRuntimes(cache, current.executable, [current.executable, ""]), /process paths/);
  assert.equal(fs.existsSync(old.executable), true);
  fs.writeFileSync(path.join(path.dirname(old.executable), "unknown.txt"), "keep");
  const unknown = path.join(cache, "f".repeat(64));
  fs.mkdirSync(unknown);
  const staging = path.join(cache, ".staging-test");
  fs.mkdirSync(staging);
  const source = path.dirname(make("链接目标", "v3", 3000));
  const link = path.join(cache, "e".repeat(64));
  fs.symlinkSync(source, link, "junction");
  assert.deepEqual(cleanupRuntimes(cache, current.executable, [current.executable]),
    { removed: 0, retained: 3, failed: 0 });
  for (const directory of [unknown, staging, link, source, path.dirname(old.executable)]) {
    assert.equal(fs.existsSync(directory), true);
  }
});

test("占用文件清理失败不影响当前副本，并在下次启动重试", (t) => {
  const { make, cache } = fixture(t);
  const old = prepareRuntime(readRuntime(make("旧源", "v1", 1000)), cache);
  const current = prepareRuntime(readRuntime(make("新源", "v2", 2000)), cache);
  const original = fs.unlinkSync;
  const mocked = t.mock.method(fs, "unlinkSync", (file) => {
    if (file === old.executable) throw Object.assign(new Error("occupied"), { code: "EBUSY" });
    return original(file);
  });
  assert.equal(cleanupRuntimes(cache, current.executable, [current.executable]).failed, 1);
  assert.equal(fs.existsSync(path.join(path.dirname(old.executable), "来源.json")), true);
  mocked.mock.restore();
  assert.equal(cleanupRuntimes(cache, current.executable, [current.executable]).removed, 1);
  assert.equal(readRuntime(current.executable).fingerprint, current.fingerprint);
});
