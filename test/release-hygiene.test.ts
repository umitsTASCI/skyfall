import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentHost } from "../src/desktop/host.ts";
import { FileSecretVault } from "../src/config/vault.ts";
import { FileMemoryStore } from "../src/memory/store.ts";
import { isSafeSkyfallTargetPath } from "../src/desktop/uninstall.ts";
import { createTestCipher } from "./support.ts";

const ROOT = resolve(fileURLToPath(new URL("../", import.meta.url)));

test("release hygiene: pre-release-check passes with zero secrets or personal paths", () => {
  const out = execFileSync("node", [join(ROOT, "scripts", "pre-release-check.mjs")], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.match(out, /SKYFALL_RELEASE_HYGIENE_OK/);
});

test("installer script enforces transactional staging, rollback, hygiene gate and helper check", () => {
  const installPs1 = readFileSync(join(ROOT, "scripts", "install-windows.ps1"), "utf8");
  assert.match(installPs1, /stagingDir/);
  assert.match(installPs1, /backupDir/);
  assert.match(installPs1, /Test-SafeInstallDir/);
  assert.match(installPs1, /ReparsePoint/);
  assert.match(installPs1, /Skyfall\.Helper/);
  assert.match(installPs1, /vault\\\.bin/);
  assert.match(installPs1, /memory\\\.bin/);
  assert.match(installPs1, /userDataUntouched=true/);
  assert.match(installPs1, /DesktopDir/);
  assert.match(installPs1, /desktopShortcut=/);
  assert.match(installPs1, /Skyfall\.lnk/);

  const setupPs1 = readFileSync(join(ROOT, "scripts", "setup-windows.ps1"), "utf8");
  assert.match(setupPs1, /Skyfall\.Helper/);
  assert.match(setupPs1, /DesktopDir/);

  const uninstallPs1 = readFileSync(join(ROOT, "scripts", "uninstall-windows.ps1"), "utf8");
  assert.match(uninstallPs1, /DesktopDir/);

  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  assert.match(readme, /npm run setup/);
  assert.match(readme, /Desktop/);
  assert.match(readme, /Start Menu/);
});

test("release setup installer packages the offline payload and enforces transactional hygiene", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.scripts["package:setup"], "node scripts/package-setup.mjs");

  const packageSetup = readFileSync(join(ROOT, "scripts", "package-setup.mjs"), "utf8");
  assert.match(packageSetup, /Skyfall-Setup-\$\{version\}\.exe/);
  assert.match(packageSetup, /Skyfall\.Payload\.zip/);
  assert.match(packageSetup, /vault\\\.bin/);
  assert.match(packageSetup, /memory\\\.bin/);
  assert.match(packageSetup, /Skyfall\.Helper\.exe/);
  assert.match(packageSetup, /Refusing symlink/);

  const setupCs = readFileSync(join(ROOT, "scripts", "installer", "SkyfallSetup.cs"), "utf8");
  assert.match(setupCs, /Skyfall\.Payload\.zip/);
  assert.match(setupCs, /stagingDir/);
  assert.match(setupCs, /backupDir/);
  assert.match(setupCs, /userDataUntouched=true/);
  assert.match(setupCs, /ReparsePoint/);
  assert.match(setupCs, /vault\.bin/);
  assert.match(setupCs, /memory\.bin/);
  assert.match(setupCs, /Escapes|escapes the staging directory/);
  assert.match(setupCs, /DesktopDir/);
  assert.match(setupCs, /Skyfall\.lnk/);

  const readme = readFileSync(join(ROOT, "README.md"), "utf8");
  assert.match(readme, /releases\/latest/);
  assert.match(readme, /Skyfall-Setup-/);
});

test("uninstall: isSafeSkyfallTargetPath rejects symlinks/junctions when present", () => {
  const root = mkdtempSync(join(tmpdir(), "skyfall-sym-"));
  try {
    const realTarget = join(root, "real", "Other");
    const linkPath = join(root, "link", "Skyfall");
    mkdirSync(realTarget, { recursive: true });
    mkdirSync(join(root, "link"), { recursive: true });
    try {
      symlinkSync(realTarget, linkPath, "junction");
    } catch {
      return;
    }
    assert.equal(isSafeSkyfallTargetPath(linkPath), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("host: wipeLocalData clears API/voice keys, bridge token, memory + .bak backups, disables integrations and revokes cloud consents", async () => {
  const dir = mkdtempSync(join(tmpdir(), "skyfall-privacy-"));
  try {
    const configPath = join(dir, "config.json");
    const vaultPath = join(dir, "vault.bin");
    const memoryPath = join(dir, "memory.bin");
    const cipher = createTestCipher();
    const vault = new FileSecretVault(vaultPath, cipher);
    const memoryStore = new FileMemoryStore(memoryPath, cipher);

    const host = new AgentHost({ configPath, vault, memoryStore, helper: null });
    await host.start();

    assert.equal(
      host.updateConfig({
        privacy: {
          shareFramesWithCloud: true,
          shareAudioWithCloud: true,
          storeTypedText: true,
          storeScreenshots: true,
          providerConsent: { openai: true, google: true },
        },
        integrations: {
          mcp: { enabled: true },
          cli: { enabled: true },
          webhooks: { enabled: true },
        },
        providers: {
          profiles: {
            openai: {
              preset: "openai",
              transport: "direct",
              baseUrl: "https://api.openai.com/v1",
              model: "gpt-4o-mini",
              local: false,
              vision: true,
              consentToSendFrames: true,
              maxTokens: 4096,
              temperature: 0.2,
              reasoningEffort: "auto",
            },
          },
        },
      }).ok,
      true,
    );

    assert.equal((await host.setApiKey("openai", "sk-user-key-999")).ok, true);
    assert.equal((await host.setApiKey("openai", "sk-user-key-888")).ok, true);
    assert.equal((await host.setVoiceKey("AIza-user-voice-key-777")).ok, true);
    await memoryStore.addFact("Kullanıcının favori rengi mavi");
    await memoryStore.addFact("Türkiye saat dilimi");

    assert.equal(existsSync(vaultPath), true);
    assert.equal(existsSync(`${vaultPath}.bak`), true);
    assert.equal(existsSync(memoryPath), true);
    assert.equal(existsSync(`${memoryPath}.bak`), true);

    const wiped = await host.wipeLocalData();
    assert.equal(wiped.ok, true);
    assert.equal(existsSync(vaultPath), false);
    assert.equal(existsSync(`${vaultPath}.bak`), false);
    assert.equal(existsSync(memoryPath), false);
    assert.equal(existsSync(`${memoryPath}.bak`), false);
    if (wiped.ok) {
      assert.equal(wiped.state.config.privacy.shareFramesWithCloud, false);
      assert.equal(wiped.state.config.privacy.shareAudioWithCloud, false);
      assert.equal(wiped.state.config.privacy.storeTypedText, false);
      assert.equal(wiped.state.config.privacy.storeScreenshots, false);
      assert.equal(wiped.state.config.privacy.providerConsent.openai, false);
      assert.equal(wiped.state.config.privacy.providerConsent.google, false);
      assert.equal(wiped.state.config.providers.profiles.openai?.consentToSendFrames, false);
      assert.equal(wiped.state.config.integrations.mcp.enabled, false);
      assert.equal(wiped.state.config.integrations.cli.enabled, false);
      assert.equal(wiped.state.config.integrations.webhooks.enabled, false);
      assert.equal(wiped.state.integrations.tokenAvailable, false);
      assert.equal(wiped.state.integrations.running, false);
      assert.equal(wiped.state.voice.gemini.keyConfigured, false);
      assert.equal(wiped.state.memory.facts.length, 0);
      assert.equal(
        wiped.state.providers.find((p) => p.id === "openai")?.apiKeyConfigured,
        false,
      );
    }

    host.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
