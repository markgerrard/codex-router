import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  assertSafeStatePurge,
  purgeManagedState,
  removeManagedCodexAgents,
  removeManagedTrayApp,
} from "../src/uninstall.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("agent cleanup removes only marked router definitions", () => {
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "codex-router-uninstall-agents-"));
  const agentsDir = path.join(testRoot, "agents");
  mkdirSync(agentsDir);
  const managed = path.join(agentsDir, "router-model-kimi-oauth-k3.toml");
  const unrecognized = path.join(agentsDir, "router-model-user-owned.toml");
  const userAgent = path.join(agentsDir, "reviewer.toml");
  writeFileSync(managed, "# Managed by Codex Router. Refresh to update.\n");
  writeFileSync(unrecognized, "# User-owned despite the reserved-looking name.\n");
  writeFileSync(userAgent, 'name = "reviewer"\n');

  try {
    const result = removeManagedCodexAgents(agentsDir);
    assert.deepEqual(result.removed, [managed]);
    assert.deepEqual(result.preserved, [unrecognized]);
    assert.equal(existsSync(managed), false);
    assert.equal(existsSync(unrecognized), true);
    assert.equal(existsSync(userAgent), true);
  } finally {
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("agent cleanup refuses a symlinked agents directory", (t) => {
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "codex-router-uninstall-link-"));
  const target = path.join(testRoot, "target");
  const linked = path.join(testRoot, "agents");
  mkdirSync(target);
  try {
    try {
      symlinkSync(target, linked, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      t.skip(`Symlinks are unavailable: ${error.message}`);
      return;
    }
    assert.throws(() => removeManagedCodexAgents(linked), /symlinked Codex agents/);
  } finally {
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("tray cleanup requires a matching ownership marker", () => {
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "codex-router-uninstall-tray-"));
  const sourceRoot = path.join(testRoot, "checkout");
  const owned = path.join(testRoot, "Owned.app");
  const foreign = path.join(testRoot, "Foreign.app");
  for (const [app, marker] of [
    [owned, sourceRoot],
    [foreign, path.join(testRoot, "other-checkout")],
  ]) {
    mkdirSync(path.join(app, "Contents", "Resources"), { recursive: true });
    writeFileSync(path.join(app, "Contents", "Resources", "router-root"), `${marker}\n`);
  }

  try {
    assert.equal(removeManagedTrayApp(owned, { sourceRoot }).removed, true);
    assert.equal(existsSync(owned), false);
    const result = removeManagedTrayApp(foreign, { sourceRoot });
    assert.equal(result.removed, false);
    assert.equal(result.reason, "unrecognized");
    assert.equal(existsSync(foreign), true);
  } finally {
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("state purge refuses broad and unowned custom directories", () => {
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "codex-router-uninstall-state-"));
  const codexHome = path.join(testRoot, "codex-home");
  const sourceRoot = path.join(testRoot, "checkout");
  const customState = path.join(testRoot, "custom-state");
  mkdirSync(customState, { recursive: true });
  writeFileSync(path.join(customState, "credential.secret"), "secret\n");

  try {
    assert.throws(
      () =>
        assertSafeStatePurge({
          stateDir: codexHome,
          codexHome,
          sourceRoot,
          manifest: undefined,
        }),
      /unsafe state directory/,
    );
    assert.throws(
      () =>
        assertSafeStatePurge({
          stateDir: testRoot,
          codexHome,
          sourceRoot,
          manifest: { version: 1, current: { sourceRoot } },
        }),
      /unsafe state directory/,
    );
    assert.throws(
      () =>
        assertSafeStatePurge({
          stateDir: customState,
          codexHome,
          sourceRoot,
          manifest: undefined,
        }),
      /without a matching install manifest/,
    );
    const result = purgeManagedState({
      stateDir: customState,
      codexHome,
      sourceRoot,
      manifest: { version: 1, current: { sourceRoot } },
    });
    assert.equal(result.removed, true);
    assert.equal(existsSync(customState), false);
  } finally {
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("purge confirmation is required before any file changes", () => {
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "codex-router-uninstall-confirm-"));
  const codexHome = path.join(testRoot, ".codex");
  const stateDir = path.join(codexHome, "codex-router");
  const configPath = path.join(codexHome, "config.toml");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(configPath, 'model = "gpt-5.6-sol"\n');
  writeFileSync(path.join(stateDir, "provider.secret"), "provider-key\n");
  const before = readFileSync(configPath, "utf8");
  const env = {
    ...process.env,
    HOME: testRoot,
    CODEX_HOME: codexHome,
    CODEX_ROUTER_STATE_DIR: stateDir,
  };

  try {
    const rejected = spawnSync(
      process.execPath,
      [path.join(root, "src", "uninstall.mjs"), "--purge"],
      { cwd: root, env, encoding: "utf8" },
    );
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /pass --yes to confirm/);
    assert.equal(readFileSync(configPath, "utf8"), before);
    assert.equal(existsSync(stateDir), true);

    const dryRun = spawnSync(
      process.execPath,
      [path.join(root, "src", "uninstall.mjs"), "--purge", "--dry-run"],
      { cwd: root, env, encoding: "utf8" },
    );
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.match(dryRun.stdout, /Would remove router state/);
    assert.equal(readFileSync(configPath, "utf8"), before);
    assert.equal(existsSync(stateDir), true);
  } finally {
    rmSync(testRoot, { recursive: true, force: true });
  }
});

test("full uninstall restores commented native settings and purges owned artifacts", () => {
  const testRoot = mkdtempSync(path.join(os.tmpdir(), "codex-router-uninstall-e2e-"));
  const codexHome = path.join(testRoot, ".codex");
  const stateDir = path.join(codexHome, "codex-router");
  const agentsDir = path.join(codexHome, "agents");
  const trayApp = path.join(testRoot, "Applications", "Model Router.app");
  const configPath = path.join(codexHome, "config.toml");
  const codexStub = path.join(testRoot, "codex-stub");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(path.join(trayApp, "Contents", "Resources"), { recursive: true });
  writeFileSync(codexStub, "#!/bin/sh\necho 'Not logged in' >&2\nexit 1\n", { mode: 0o755 });
  writeFileSync(
    configPath,
    'model = "gpt-5.6-sol" # keep native model\nmodel_provider = "openai" # keep subscription login\n',
  );
  writeFileSync(path.join(stateDir, "caller-secret"), "test-caller-key-with-enough-entropy-123456\n");
  writeFileSync(path.join(stateDir, "provider.secret"), "provider-key\n");
  writeFileSync(
    path.join(agentsDir, "router-model-kimi-oauth-k3.toml"),
    "# Managed by Codex Router. Refresh to update.\n",
  );
  writeFileSync(path.join(agentsDir, "reviewer.toml"), 'name = "reviewer"\n');
  writeFileSync(
    path.join(trayApp, "Contents", "Resources", "router-root"),
    `${root}\n`,
  );

  const env = {
    ...process.env,
    HOME: testRoot,
    CODEX_HOME: codexHome,
    CODEX_ROUTER_STATE_DIR: stateDir,
    CODEX_ROUTER_SERVICE_PLATFORM: "linux",
    CODEX_BIN: codexStub,
    XDG_CONFIG_HOME: path.join(testRoot, "config"),
  };

  try {
    execFileSync(
      process.execPath,
      [path.join(root, "src", "config-manager.mjs"), "login-free-enable", "kimi-oauth/k3"],
      { cwd: root, env, stdio: "pipe" },
    );
    const result = spawnSync(
      process.execPath,
      [path.join(root, "src", "uninstall.mjs"), "--purge", "--yes"],
      { cwd: root, env, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const restored = readFileSync(configPath, "utf8");
    assert.match(restored, /^model = "gpt-5\.6-sol"$/m);
    assert.match(restored, /^model_provider = "openai"$/m);
    assert.doesNotMatch(restored, /codex-router|kimi-oauth/);
    assert.equal(existsSync(stateDir), false);
    assert.equal(existsSync(path.join(codexHome, "config.toml.pre-codex-router")), false);
    assert.equal(existsSync(path.join(agentsDir, "router-model-kimi-oauth-k3.toml")), false);
    assert.equal(existsSync(path.join(agentsDir, "reviewer.toml")), true);
    assert.equal(existsSync(trayApp), false);
    assert.match(result.stdout, /Your OpenAI login was not removed/);
  } finally {
    rmSync(testRoot, { recursive: true, force: true });
  }
});
