import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readInstallManifest } from "./install-manifest.mjs";
import {
  BACKUP_PATH,
  CODEX_AGENTS_DIR,
  CODEX_HOME,
  LEGACY_TRAY_APP_PATH,
  SOURCE_ROOT,
  STATE_DIR,
  TRAY_APP_PATH,
} from "./paths.mjs";
import { stateOwnershipMessage, stateOwnershipStatus } from "./state-owner.mjs";

const managedAgentHeader = "# Managed by Codex Router.";
const managedAgentName = /^router-model-[a-z0-9-]+\.toml$/;
const trayBundleIdentifier = "io.github.codex-router.tray";

function canonical(target) {
  const resolved = path.resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    const suffix = [];
    let existing = resolved;
    while (!existsSync(existing)) {
      const parent = path.dirname(existing);
      if (parent === existing) return resolved;
      suffix.unshift(path.basename(existing));
      existing = parent;
    }
    try {
      return path.join(realpathSync(existing), ...suffix);
    } catch {
      return resolved;
    }
  }
}

function isDirectoryEmpty(directory) {
  return existsSync(directory) && readdirSync(directory).length === 0;
}

export function removeManagedCodexAgents(agentsDir = CODEX_AGENTS_DIR) {
  if (!existsSync(agentsDir)) return { removed: [], preserved: [] };
  if (lstatSync(agentsDir).isSymbolicLink()) {
    throw new Error(`Refusing to clean symlinked Codex agents directory: ${agentsDir}`);
  }
  const removed = [];
  const preserved = [];
  for (const name of readdirSync(agentsDir)) {
    if (!managedAgentName.test(name)) continue;
    const target = path.join(agentsDir, name);
    let managed = false;
    try {
      managed =
        !lstatSync(target).isSymbolicLink() &&
        readFileSync(target, "utf8").startsWith(managedAgentHeader);
    } catch {
      // An unreadable or unusual file is user-owned for deletion purposes.
    }
    if (!managed) {
      preserved.push(target);
      continue;
    }
    unlinkSync(target);
    removed.push(target);
  }
  if (isDirectoryEmpty(agentsDir)) rmSync(agentsDir, { recursive: false });
  return { removed, preserved };
}

function trayRootMarker(appPath) {
  return path.join(appPath, "Contents", "Resources", "router-root");
}

function trayInfoPath(appPath) {
  return path.join(appPath, "Contents", "Info.plist");
}

function recognizedLegacyTray(appPath) {
  try {
    const info = readFileSync(trayInfoPath(appPath), "utf8");
    const executable = path.join(appPath, "Contents", "MacOS", "ModelRouterTray");
    return info.includes(trayBundleIdentifier) && existsSync(executable);
  } catch {
    return false;
  }
}

export function removeManagedTrayApp(
  appPath,
  { sourceRoot = SOURCE_ROOT, allowLegacy = false } = {},
) {
  if (!existsSync(appPath)) return { removed: false, reason: "absent", path: appPath };
  if (lstatSync(appPath).isSymbolicLink()) {
    return { removed: false, reason: "symlink", path: appPath };
  }
  const markerPath = trayRootMarker(appPath);
  let marker;
  try {
    marker = readFileSync(markerPath, "utf8").trim();
  } catch {
    marker = undefined;
  }
  const owned = marker
    ? canonical(marker) === canonical(sourceRoot)
    : allowLegacy && recognizedLegacyTray(appPath);
  if (!owned) return { removed: false, reason: "unrecognized", path: appPath };
  rmSync(appPath, { recursive: true, force: false });
  return { removed: true, path: appPath };
}

export function assertSafeStatePurge({
  stateDir = STATE_DIR,
  codexHome = CODEX_HOME,
  sourceRoot = SOURCE_ROOT,
  manifest = readInstallManifest(),
} = {}) {
  const target = canonical(stateDir);
  const protectedPaths = [path.parse(target).root, os.homedir(), codexHome, sourceRoot]
    .map(canonical);
  const containsProtectedPath = protectedPaths.some((protectedPath) => {
    const relative = path.relative(target, protectedPath);
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  });
  if (containsProtectedPath) {
    throw new Error(`Refusing to purge unsafe state directory: ${target}`);
  }
  if (existsSync(stateDir) && lstatSync(stateDir).isSymbolicLink()) {
    throw new Error(`Refusing to purge symlinked state directory: ${stateDir}`);
  }
  const recordedOwner = manifest?.current?.sourceRoot;
  const owned = recordedOwner && canonical(recordedOwner) === canonical(sourceRoot);
  const defaultState = canonical(path.join(codexHome, "codex-router"));
  if (!owned && target !== defaultState) {
    throw new Error(
      `Refusing to purge custom state without a matching install manifest: ${target}`,
    );
  }
  return target;
}

export function purgeManagedState(options = {}) {
  const stateDir = options.stateDir || STATE_DIR;
  const target = assertSafeStatePurge({ ...options, stateDir });
  if (existsSync(stateDir)) rmSync(stateDir, { recursive: true, force: false });
  return { removed: !existsSync(stateDir), path: target };
}

function runNodeScript(relativePath, args) {
  const result = spawnSync(process.execPath, [path.join(SOURCE_ROOT, relativePath), ...args], {
    cwd: SOURCE_ROOT,
    env: process.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = String(result.stderr || result.stdout || "").trim();
    throw new Error(detail || `${relativePath} exited with status ${result.status}.`);
  }
  return String(result.stdout || "").trim();
}

function usage() {
  return "Usage: uninstall [--purge --yes] [--dry-run]";
}

function parseArguments(args) {
  const options = { purge: false, yes: false, dryRun: false, help: false };
  for (const argument of args) {
    if (argument === "--purge") options.purge = true;
    else if (argument === "--yes") options.yes = true;
    else if (argument === "--dry-run") options.dryRun = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else throw new Error(`${usage()}\nUnknown argument: ${argument}`);
  }
  if (options.yes && !options.purge) {
    throw new Error(`${usage()}\n--yes is valid only with --purge.`);
  }
  if (options.purge && !options.yes && !options.dryRun) {
    throw new Error(
      `${usage()}\n--purge permanently deletes router credentials, logs, caches, and backups; pass --yes to confirm.`,
    );
  }
  return options;
}

function reportAction(message, dryRun) {
  process.stdout.write(`${dryRun ? "Would " : ""}${message}\n`);
}

export function runUninstall(args = process.argv.slice(2)) {
  const options = parseArguments(args);
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return { help: true, failures: [] };
  }
  const ownership = stateOwnershipStatus();
  if (ownership.foreign && !ownership.overridden) {
    throw new Error(stateOwnershipMessage("uninstall Codex Router", ownership));
  }
  if (options.purge) {
    // Validate the destructive target before changing any active integration.
    assertSafeStatePurge();
  }
  if (options.dryRun) {
    reportAction("restore native Codex configuration", true);
    reportAction("stop and remove the tray service", true);
    reportAction("stop and remove the router service", true);
    reportAction("remove router-managed Codex agent definitions", true);
    reportAction("remove recognized Model Router tray applications", true);
    if (options.purge) {
      reportAction(`remove router state at ${STATE_DIR}`, true);
      reportAction(`remove the recovery backup at ${BACKUP_PATH}`, true);
    }
    process.stdout.write(`Checkout retained at ${SOURCE_ROOT}\n`);
    return { dryRun: true, purge: options.purge, failures: [] };
  }

  const failures = [];
  const attempt = (label, action) => {
    try {
      const result = action();
      reportAction(label, false);
      return result;
    } catch (error) {
      failures.push({ label, error: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  };

  attempt("Restored native Codex configuration.", () =>
    runNodeScript("src/config-manager.mjs", ["disable"]),
  );
  attempt("Removed the tray background service.", () =>
    runNodeScript("src/tray-service.mjs", ["uninstall"]),
  );
  attempt("Removed the router background service.", () =>
    runNodeScript("src/service.mjs", ["uninstall"]),
  );
  const agents = attempt("Removed router-managed Codex agent definitions.", () =>
    removeManagedCodexAgents(),
  );
  if (agents?.preserved.length) {
    process.stdout.write(
      `Preserved ${agents.preserved.length} unrecognized router-model file(s).\n`,
    );
  }

  const allowLegacyTray = Boolean(readInstallManifest()?.current?.sourceRoot);
  for (const appPath of new Set([TRAY_APP_PATH, LEGACY_TRAY_APP_PATH])) {
    const tray = attempt(`Checked tray application at ${appPath}.`, () =>
      removeManagedTrayApp(appPath, { allowLegacy: allowLegacyTray }),
    );
    if (tray && !tray.removed && tray.reason !== "absent") {
      process.stdout.write(
        `Preserved unrecognized tray application at ${appPath} (${tray.reason}).\n`,
      );
    }
  }

  if (options.purge && failures.length === 0) {
    attempt(`Removed router state at ${STATE_DIR}.`, () => purgeManagedState());
    attempt(`Removed the recovery backup at ${BACKUP_PATH}.`, () => {
      if (existsSync(BACKUP_PATH)) unlinkSync(BACKUP_PATH);
    });
  } else if (options.purge) {
    failures.push({
      label: "Purge skipped.",
      error: "Active integration cleanup did not fully succeed, so credentials and recovery data were retained.",
    });
  }

  process.stdout.write(`Checkout retained at ${SOURCE_ROOT}\n`);
  process.stdout.write("Fully quit and reopen Codex. Your OpenAI login was not removed.\n");
  if (failures.length) {
    for (const failure of failures) {
      process.stderr.write(`${failure.label} ${failure.error}\n`);
    }
    const error = new Error(`Uninstall completed with ${failures.length} failure(s).`);
    error.failures = failures;
    throw error;
  }
  return { dryRun: false, purge: options.purge, failures: [] };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    runUninstall();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
