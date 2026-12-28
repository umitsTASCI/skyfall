import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildUninstallScript,
  isSafeSkyfallTargetPath,
  resolveUninstallTargets,
} from "../src/desktop/uninstall.ts";

test("uninstall: isSafeSkyfallTargetPath allows valid Skyfall paths and blocks unsafe ones", () => {
  const root = mkdtempSync(join(tmpdir(), "skyfall-safe-"));
  try {
    const validInstall = join(root, "ProgramFiles", "Skyfall");
    const validShortcut = join(root, "Desktop", "Skyfall.lnk");
    const gitCheckout = join(root, "repo", "Skyfall");
    mkdirSync(gitCheckout, { recursive: true });
    mkdirSync(join(gitCheckout, ".git"), { recursive: true });

    assert.equal(isSafeSkyfallTargetPath(validInstall), true);
    assert.equal(isSafeSkyfallTargetPath(validShortcut), true);
    assert.equal(isSafeSkyfallTargetPath("C:\\Program Files\\Skyfall"), true);

    assert.equal(isSafeSkyfallTargetPath("C:\\"), false);
    assert.equal(isSafeSkyfallTargetPath("C:\\Skyfall"), false);
    assert.equal(isSafeSkyfallTargetPath("C:\\Program Files"), false);
    assert.equal(isSafeSkyfallTargetPath("C:\\Users\\hp\\AppData\\Local"), false);
    assert.equal(isSafeSkyfallTargetPath(join(root, "OtherApp")), false);
    assert.equal(isSafeSkyfallTargetPath("relative\\Skyfall"), false);
    assert.equal(isSafeSkyfallTargetPath("C:\\Program Files\\Skyfall\nrm"), false);
    assert.equal(isSafeSkyfallTargetPath(gitCheckout), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("uninstall: dry-run script reports targets without deleting any sandbox files", () => {
  const root = mkdtempSync(join(tmpdir(), "skyfall-uninst-dry-"));
  try {
    const installDir = join(root, "prog", "Skyfall");
    const localDataDir = join(root, "local", "Skyfall");
    const roamingDataDir = join(root, "roaming", "skyfall");
    const shortcut = join(root, "Desktop", "Skyfall.lnk");
    for (const dir of [installDir, localDataDir, roamingDataDir, join(root, "Desktop")]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(join(installDir, "Skyfall.exe"), "fake");
    writeFileSync(join(localDataDir, "config.json"), "{}");
    writeFileSync(join(roamingDataDir, "state.txt"), "ok");
    writeFileSync(shortcut, "lnk");

    const scriptPath = join(root, "uninstall-dry.ps1");
    const targets = {
      installDir,
      localDataDir,
      roamingDataDir,
      shortcuts: [shortcut],
      registryRunValue: "Skyfall",
    };
    writeFileSync(
      scriptPath,
      buildUninstallScript(targets, {
        dryRun: true,
        skipProcesses: true,
        skipRegistry: true,
        selfDelete: false,
      }),
      "utf8",
    );

    const run = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.match(run.stdout, /SKYFALL_UNINSTALL_DRY_RUN/);
    assert.equal(existsSync(join(installDir, "Skyfall.exe")), true);
    assert.equal(existsSync(join(localDataDir, "config.json")), true);
    assert.equal(existsSync(join(roamingDataDir, "state.txt")), true);
    assert.equal(existsSync(shortcut), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("uninstall: live sandbox removes targets, self-deletes script, and refuses .git checkout", () => {
  const root = mkdtempSync(join(tmpdir(), "skyfall-uninst-live-"));
  try {
    const installDir = join(root, "prog", "Skyfall");
    const localDataDir = join(root, "local", "Skyfall");
    const roamingDataDir = join(root, "roaming", "skyfall");
    const gitRepoDir = join(root, "checkout", "Skyfall");
    const shortcut = join(root, "Desktop", "Skyfall.lnk");
    for (const dir of [installDir, localDataDir, roamingDataDir, gitRepoDir, join(gitRepoDir, ".git"), join(root, "Desktop")]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(join(installDir, "Skyfall.exe"), "fake");
    writeFileSync(join(localDataDir, "config.json"), "{}");
    writeFileSync(join(roamingDataDir, "state.txt"), "ok");
    writeFileSync(join(gitRepoDir, "README.md"), "keep");
    writeFileSync(shortcut, "lnk");

    const scriptPath = join(root, "uninstall-live.ps1");
    const targets = {
      installDir,
      localDataDir,
      roamingDataDir,
      shortcuts: [shortcut],
      registryRunValue: "Skyfall",
    };
    writeFileSync(
      scriptPath,
      buildUninstallScript(targets, {
        skipProcesses: true,
        skipRegistry: true,
        selfDelete: true,
      }),
      "utf8",
    );

    const run = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
      { encoding: "utf8" },
    );
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.match(run.stdout, /SKYFALL_UNINSTALL_OK/);
    assert.equal(existsSync(installDir), false);
    assert.equal(existsSync(localDataDir), false);
    assert.equal(existsSync(roamingDataDir), false);
    assert.equal(existsSync(shortcut), false);
    assert.equal(existsSync(scriptPath), false);

    // Separate check that a .git-containing Skyfall directory is refused.
    const gitScriptPath = join(root, "uninstall-git.ps1");
    writeFileSync(
      gitScriptPath,
      buildUninstallScript(
        {
          installDir: gitRepoDir,
          localDataDir: "",
          roamingDataDir: "",
          shortcuts: [],
          registryRunValue: "Skyfall",
        },
        { skipProcesses: true, skipRegistry: true, selfDelete: false },
      ),
      "utf8",
    );
    const gitRun = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", gitScriptPath],
      { encoding: "utf8" },
    );
    assert.equal(gitRun.status, 0, gitRun.stderr || gitRun.stdout);
    assert.match(gitRun.stdout, /SKYFALL_UNINSTALL_SKIP_UNSAFE/);
    assert.equal(existsSync(join(gitRepoDir, "README.md")), true);

    const resolved = resolveUninstallTargets({
      installDir: join(root, "pf", "Skyfall"),
      programDataDir: join(root, "pd"),
      localAppDataDir: join(root, "lad"),
      appDataDir: join(root, "ad"),
      userProfileDir: join(root, "up"),
      publicDir: join(root, "pub"),
    });
    assert.equal(resolved.shortcuts.length, 4);
    assert.ok(resolved.shortcuts.includes(join(root, "pub", "Desktop", "Skyfall.lnk")));
    assert.equal(resolved.registryRunValue, "Skyfall");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
