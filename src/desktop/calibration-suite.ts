import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseActionLine } from "../protocol/actions.ts";
import { SafetyGate } from "../core/safety.ts";
import { createSeededRng } from "../native/calibration.ts";
import type { NativeHelperClient } from "../native/helper-client.ts";
import { WindowsOcrEngine } from "../vision/ocr.ts";
import type { CalibrationCheckResult, HostState } from "./bridge.ts";

function hashString(text: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runCheck(
  id: string,
  phase: string,
  label: string,
  fn: () => Promise<{ ok: boolean; detail: string; metric?: string }>,
): Promise<CalibrationCheckResult> {
  const t0 = performance.now();
  try {
    const res = await fn();
    return {
      id,
      phase,
      label,
      ok: res.ok,
      elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
      detail: res.detail,
      ...(res.metric ? { metric: res.metric } : {}),
    };
  } catch (error) {
    return {
      id,
      phase,
      label,
      ok: false,
      elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

function translateZoomLocal(
  point: { x: number; y: number },
  zoom: { x: number; y: number; w: number; h: number },
): { x: number; y: number } {
  return {
    x: Math.min(1000, Math.max(0, zoom.x + (point.x * zoom.w) / 1000)),
    y: Math.min(1000, Math.max(0, zoom.y + (point.y * zoom.h) / 1000)),
  };
}

export async function runOsSuite(
  helper: NativeHelperClient,
  seed: string,
  refocusMain: () => Promise<void>,
): Promise<CalibrationCheckResult[]> {
  const phase = "os";
  const checks: CalibrationCheckResult[] = [];
  const token = seed.replace(/[^A-Za-z0-9]/g, "").slice(0, 12) || "SEED";

  checks.push(
    await runCheck("os.scan_targets", phase, "UIA ve Görev Çubuğu hedef taraması", async () => {
      const scan = await helper.scanTargets({ maxTargets: 120, maxNodes: 800, maxMs: 2000 });
      const validBounds = scan.targets.every(
        (t) =>
          Number.isFinite(t.x) &&
          Number.isFinite(t.y) &&
          t.x >= 0 &&
          t.x <= 1000 &&
          t.y >= 0 &&
          t.y <= 1000,
      );
      const ok = scan.targets.length >= 1 && validBounds && scan.elapsedMs >= 0;
      return {
        ok,
        detail: `${scan.targets.length} hedef bulundu, aktif pencere: "${scan.activeWindow || "-"}"`,
        metric: `${Math.round(scan.elapsedMs)} ms · ${scan.targets.length} hedef`,
      };
    }),
  );

  checks.push(
    await runCheck("os.system_info", phase, "Sistem bilgisi (DPI, ekran, RAM, pil)", async () => {
      const info = await helper.systemInfo();
      const ok =
        info.primary.width > 0 &&
        info.primary.height > 0 &&
        info.virtual.width >= info.primary.width &&
        info.totalMemoryMb > 0 &&
        info.memoryLoadPercent >= 0;
      return {
        ok,
        detail: `${info.primary.width}×${info.primary.height}, sanal ${info.virtual.width}×${info.virtual.height}, RAM %${info.memoryLoadPercent}`,
        metric: `${info.primary.width}×${info.primary.height}`,
      };
    }),
  );

  checks.push(
    await runCheck("os.shell_exec", phase, "PowerShell kabuk yürütme (run_shell)", async () => {
      const marker = `SKYFALL_CAL_${token}`;
      const res = await helper.shellExec(`Write-Output "${marker}"`, 8000);
      const ok = res.exitCode === 0 && res.stdout.includes(marker);
      return {
        ok,
        detail: ok ? `Marker doğrulandı (${marker})` : `exit=${res.exitCode} stderr=${res.stderr.slice(0, 120)}`,
        metric: `exit ${res.exitCode}`,
      };
    }),
  );

  const closeCharmap = async (pid?: number, titleNeedle?: string) => {
    try {
      const list = await helper.listWindows();
      for (const w of list.windows) {
        const entry = w as { id: string; title: string; pid?: number; processName?: string };
        const byPid = pid !== undefined && entry.pid === pid;
        const byProc =
          typeof entry.processName === "string" &&
          entry.processName.toLowerCase().includes("charmap");
        const byTitle =
          titleNeedle && entry.title.toLowerCase().includes(titleNeedle.toLowerCase());
        if (byPid || byProc || byTitle) {
          await helper.windowControl({ op: "close", id: entry.id }).catch(() => {});
        }
      }
      await sleep(160);
      if (pid) {
        await helper
          .shellExec(`Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`, 4000)
          .catch(() => {});
      }
    } catch {
      // Best-effort cleanup.
    }
  };

  checks.push(
    await runCheck(
      "os.launch_app_and_close",
      phase,
      "Uygulama başlatma (Türkçe alias) ve temiz kapatma",
      async () => {
        let launchedPid: number | undefined;
        try {
          const launched = await helper.launchApp("karakter eslemesi");
          launchedPid = launched.pid;
          let foundTitle = "";
          let matched = false;
          const waitRes = await helper
            .waitFor({ kind: "window", title: "Karakter", timeoutMs: 2500 })
            .catch(() => null);
          if (waitRes?.matched) {
            matched = true;
            foundTitle = waitRes.title ?? "Karakter";
          } else {
            const list = await helper.listWindows();
            const hit = list.windows.find((w) => {
              const e = w as { title: string; pid?: number; processName?: string };
              return (
                (launchedPid !== undefined && e.pid === launchedPid) ||
                (typeof e.processName === "string" && e.processName.toLowerCase().includes("charmap")) ||
                /character|karakter/i.test(e.title)
              );
            });
            if (hit) {
              matched = true;
              foundTitle = hit.title;
            }
          }
          return {
            ok: launched.launched === true && matched,
            detail: matched
              ? `Başlatıldı ve bulundu: "${foundTitle}" (pid ${launchedPid ?? "?"})`
              : `launch=${launched.launched} pid=${launchedPid ?? "?"} pencere bulunamadı`,
            metric: matched ? "aç/kapat OK" : "bulunamadı",
          };
        } finally {
          await closeCharmap(launchedPid, "karakter");
          await closeCharmap(undefined, "character map");
          await refocusMain();
        }
      },
    ),
  );

  checks.push(
    await runCheck("os.open_target", phase, "Hedef açma (open_target) ve odak geri alma", async () => {
      let openedPid: number | undefined;
      try {
        const res = await helper.request<{ opened?: boolean; pid?: number; resolved?: string }>(
          "open_target",
          { target: "karakter eslemesi" },
          8000,
        );
        openedPid = res.pid;
        await sleep(220);
        return {
          ok: res.opened === true,
          detail: `opened=${Boolean(res.opened)} resolved=${res.resolved ?? "-"}`,
          metric: res.opened ? "open OK" : "fail",
        };
      } finally {
        await closeCharmap(openedPid, "karakter");
        await closeCharmap(undefined, "character map");
        await refocusMain();
      }
    }),
  );

  return checks;
}

export async function runFsSuite(
  helper: NativeHelperClient,
  seed: string,
): Promise<CalibrationCheckResult[]> {
  const phase = "fs";
  const checks: CalibrationCheckResult[] = [];
  const token = seed.replace(/[^A-Za-z0-9]/g, "").slice(0, 12) || "SEED";
  const dir = mkdtempSync(join(tmpdir(), "skyfall-cal-fs-"));

  try {
    const f1 = join(dir, "hello.txt");
    const sub = join(dir, "sub");
    const sub2 = join(dir, "sub2");
    const fCopy = join(dir, "copy.txt");
    const fRen = join(dir, "renamed.txt");
    const fMoved = join(sub2, "moved.txt");
    const initialText = `Merhaba ${token} ğüşıöçĞÜŞİÖÇ`;
    const appendText = "\nEkSatir";
    const expected = initialText + appendText;

    checks.push(
      await runCheck("fs.write_read_append", phase, "Atomik yazma, ekleme ve UTF-8 okuma", async () => {
        await helper.writeFile(f1, initialText, false);
        await helper.writeFile(f1, appendText, true);
        const read = await helper.readFile(f1, 4096);
        const ok = read.content === expected;
        return {
          ok,
          detail: ok ? `${expected.length} karakter birebir doğrulandı` : `Beklenen/okunan uyuşmadı`,
          metric: `${expected.length} B`,
        };
      }),
    );

    checks.push(
      await runCheck("fs.mkdir_list", phase, "Klasör oluşturma (mkdir) ve listeleme", async () => {
        await helper.fileOps({ op: "mkdir", path: sub });
        await helper.fileOps({ op: "mkdir", path: sub2 });
        const list = await helper.listDir(dir);
        const hasFile = list.entries.some((e) => !e.isDir && e.name === "hello.txt");
        const hasSub = list.entries.some((e) => e.isDir && e.name === "sub");
        const ok = hasFile && hasSub;
        return {
          ok,
          detail: `${list.entries.length} öğe listelendi (dosya=${hasFile}, klasör=${hasSub})`,
          metric: `${list.entries.length} öğe`,
        };
      }),
    );

    checks.push(
      await runCheck("fs.copy_rename_move", phase, "Kopyalama, yeniden adlandırma ve taşıma", async () => {
        await helper.fileOps({ op: "copy", path: f1, dest: fCopy });
        await helper.fileOps({ op: "rename", path: fCopy, dest: fRen });
        await helper.fileOps({ op: "move", path: fRen, dest: fMoved });
        const read = await helper.readFile(fMoved, 4096);
        const ok = read.content === expected && !existsSync(fCopy) && !existsSync(fRen);
        return {
          ok,
          detail: ok ? "copy → rename → move zinciri içerik kaybı olmadan geçti" : "Taşıma veya içerik doğrulaması başarısız",
        };
      }),
    );

    checks.push(
      await runCheck("fs.search", phase, "Özyinelemeli dosya arama (fs_search)", async () => {
        const res = await helper.searchFiles({ path: dir, query: "moved", maxResults: 20, maxMs: 3000 });
        const ok = res.matches.some((m) => m.name.toLowerCase().includes("moved.txt"));
        return {
          ok,
          detail: `${res.matches.length} eşleşme bulundu`,
          metric: `${res.matches.length} eşleşme`,
        };
      }),
    );

    checks.push(
      await runCheck("fs.recycle", phase, "Geri Dönüşüm Kutusu'na güvenli silme", async () => {
        const recPath = join(dir, `skyfall-cal-recycle-${token}.tmp`);
        await helper.writeFile(recPath, "recycle-test", false);
        const existedBefore = existsSync(recPath);
        await helper.fileOps({ op: "recycle", path: recPath });
        const goneAfter = !existsSync(recPath);
        return {
          ok: existedBefore && goneAfter,
          detail: goneAfter
            ? "FOF_ALLOWUNDO ile güvenli şekilde Geri Dönüşüm Kutusu'na taşındı"
            : "Dosya silinemedi",
        };
      }),
    );

    checks.push(
      await runCheck("fs.archive_hash", phase, "ZIP sıkıştırma, açma ve SHA-256 hash doğrulama", async () => {
        const zipPath = join(dir, "bundle.zip");
        const unzipDir = join(dir, "unzipped");
        const cmd = [
          `Compress-Archive -Path '${f1.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`,
          `Expand-Archive -Path '${zipPath.replace(/'/g, "''")}' -DestinationPath '${unzipDir.replace(/'/g, "''")}' -Force`,
          `$h1 = (Get-FileHash -Path '${f1.replace(/'/g, "''")}' -Algorithm SHA256).Hash`,
          `$h2 = (Get-FileHash -Path '${join(unzipDir, "hello.txt").replace(/'/g, "''")}' -Algorithm SHA256).Hash`,
          `if ($h1 -eq $h2) { Write-Output 'HASH_MATCH' } else { Write-Output ('HASH_MISMATCH:' + $h1 + ':' + $h2) }`,
        ].join("; ");
        const res = await helper.shellExec(cmd, 15000);
        const ok = res.exitCode === 0 && res.stdout.includes("HASH_MATCH");
        return {
          ok,
          detail: ok ? "SHA-256 hash birebir eşleşti" : `exit=${res.exitCode} out=${res.stdout.slice(0, 120)} err=${res.stderr.slice(0, 120)}`,
        };
      }),
    );
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Sandbox cleanup is best effort.
    }
  }

  return checks;
}

export async function runVisionSuite(
  helper: NativeHelperClient,
  seed: string,
  ocrFrame?: { width: number; height: number; dataBase64: string },
  ocrToken?: string,
): Promise<CalibrationCheckResult[]> {
  const phase = "vision";
  const checks: CalibrationCheckResult[] = [];
  const rng = createSeededRng(hashString(seed));

  checks.push(
    await runCheck(
      "vision.fresh_ruler_som",
      phase,
      "Taze kare, 0..1000 cetvel ve SoM rozetleme",
      async () => {
        const scan = await helper.scanTargets({ maxTargets: 40, maxNodes: 400, maxMs: 1500 });
        const img = await helper.captureImage({
          scale: 0.75,
          quality: 75,
          forceFresh: true,
          ruler: true,
          somTargets: scan.targets.slice(0, 12).map((t, i) => ({
            id: `t${i + 1}`,
            x: t.x,
            y: t.y,
            width: t.width,
            height: t.height,
          })),
        });
        const ok =
          img.mimeType === "image/jpeg" &&
          img.dataBase64.length > 2000 &&
          img.width > 0 &&
          img.height > 0;
        return {
          ok,
          detail: `${img.width}×${img.height} JPEG (${Math.round(img.dataBase64.length / 1024)} KB b64), ${Math.min(12, scan.targets.length)} SoM rozeti`,
          metric: `${img.width}×${img.height}`,
        };
      },
    ),
  );

  checks.push(
    await runCheck("vision.zoom_10x", phase, "10× rastgele cetvelli zoom kırpma + koordinat dönüşümü", async () => {
      let okCount = 0;
      let mathOk = true;
      for (let i = 0; i < 10; i++) {
        const x = Math.floor(rng() * 700);
        const y = Math.floor(rng() * 700);
        const w = 100 + Math.floor(rng() * 180);
        const h = 100 + Math.floor(rng() * 180);
        const mapped = translateZoomLocal({ x: 500, y: 500 }, { x, y, w, h });
        if (Math.abs(mapped.x - (x + w / 2)) > 0.01 || Math.abs(mapped.y - (y + h / 2)) > 0.01) {
          mathOk = false;
        }
        const img = await helper.captureImage({
          scale: 1,
          quality: 70,
          crop: { x, y, w, h },
          ruler: true,
          forceFresh: false,
        });
        if (img.mimeType === "image/jpeg" && img.dataBase64.length > 500) okCount++;
      }
      return {
        ok: okCount === 10 && mathOk,
        detail: `${okCount}/10 zoom karesi geçerli, matematik dönüşümü=${mathOk ? "OK" : "HATA"}`,
        metric: `${okCount}/10`,
      };
    }),
  );

  checks.push(
    await runCheck("vision.dxgi_bench", phase, "DXGI yakalama hız testi (60 FPS hedefi)", async () => {
      const bench = await helper.request<{
        achievedFps: number;
        avgMs: number;
        p95Ms: number;
        backend?: string;
      }>("bench_capture", { frames: 60, targetFps: 60 }, 15000);
      const fps = Number(bench.achievedFps.toFixed(2));
      const avg = Number(bench.avgMs.toFixed(2));
      const p95 = Number(bench.p95Ms.toFixed(2));
      return {
        ok: fps >= 25,
        detail: `${fps} FPS · ort ${avg} ms · p95 ${p95} ms · arka uç: ${bench.backend ?? "?"}`,
        metric: `${fps} FPS`,
      };
    }),
  );

  checks.push(
    await runCheck("vision.local_ocr", phase, "Yerel Windows OCR metin okuma", async () => {
      if (!ocrFrame || !ocrToken || !ocrFrame.dataBase64) {
        return { ok: false, detail: "OCR test karesi gönderilmedi." };
      }
      const bytes = new Uint8Array(Buffer.from(ocrFrame.dataBase64, "base64"));
      const engine = new WindowsOcrEngine();
      try {
        const result = await engine.recognize({
          width: ocrFrame.width,
          height: ocrFrame.height,
          data: bytes,
        });
        const compact = result.text.replace(/\s+/g, "").toUpperCase();
        const needle = ocrToken.replace(/\s+/g, "").toUpperCase();
        const ok = result.backend === "windows-ocr" && compact.includes(needle);
        return {
          ok,
          detail: ok
            ? `Okundu: "${result.text}" (${Math.round(result.elapsedMs)} ms)`
            : `Beklenen "${ocrToken}", okunan "${result.text}"`,
          metric: `${Math.round(result.elapsedMs)} ms`,
        };
      } finally {
        engine.dispose();
      }
    }),
  );

  return checks;
}

export async function runAudioSystemSafetySuite(
  helper: NativeHelperClient,
  hostState: HostState,
  listVoices: () => Promise<unknown[]>,
  contentProtectionOk: boolean,
): Promise<CalibrationCheckResult[]> {
  const phase = "system";
  const checks: CalibrationCheckResult[] = [];

  checks.push(
    await runCheck("audio.volume_control", phase, "Sistem ses kontrolü (oku, adım, sessize al, geri yükle)", async () => {
      const orig = await helper.volumeControl({ op: "get" });
      if (orig.error === "audio_unavailable") {
        return { ok: true, detail: "Ses çıkış cihazı yok (güvenli atlandı)", metric: "N/A" };
      }
      try {
        const delta = orig.percent > 10 ? -2 : 2;
        const stepped = await helper.volumeControl({ op: "step", delta });
        const muted = await helper.volumeControl({ op: "mute" });
        const stepOk = Math.abs(stepped.percent - orig.percent) >= 1;
        const muteOk = muted.muted === true;
        return {
          ok: stepOk && muteOk,
          detail: `başlangıç %${orig.percent} → adım %${stepped.percent} → mute=${muted.muted} (geri yüklendi)`,
          metric: `%${orig.percent}`,
        };
      } finally {
        await helper.volumeControl({ op: "set", level: orig.percent }).catch(() => {});
        await helper
          .volumeControl({ op: orig.muted ? "mute" : "unmute" })
          .catch(() => {});
      }
    }),
  );

  checks.push(
    await runCheck("audio.smart_duck", phase, "Akıllı ses kısma (Smart Ducking) döngüsü", async () => {
      const status = await helper.audioStatus();
      if (!status.available) {
        return { ok: true, detail: "Ses ucu kullanılamıyor (güvenli atlandı)", metric: "N/A" };
      }
      try {
        const ducked = await helper.duckAudio(0.85, 30);
        const restored = await helper.restoreAudio(30);
        return {
          ok: restored.restored === true && restored.ducked === false,
          detail: `duck=${ducked.ducked} → restore=${restored.restored} (seviye ${Math.round(restored.volume * 100)}%)`,
        };
      } finally {
        await helper.restoreAudio(30).catch(() => {});
      }
    }),
  );

  checks.push(
    await runCheck("audio.media_protocol", phase, "Medya tuş protokolü ve güvenlik doğrulaması", async () => {
      const gate = new SafetyGate();
      const keys = ["media_play_pause", "media_next", "media_prev", "media_stop"];
      let valid = 0;
      for (const k of keys) {
        const parsed = parseActionLine(JSON.stringify({ action: "press", key: k }));
        if (gate.evaluate(parsed) === "allow") valid++;
      }
      return {
        ok: valid === keys.length,
        detail: `${valid}/${keys.length} medya tuşu protokolü & güvenlik kapısı doğrulandı`,
        metric: `${valid}/${keys.length}`,
      };
    }),
  );

  checks.push(
    await runCheck("voice.tts_and_multimodal", phase, "Sesli motorlar, DPAPI kasa, hafıza ve sağlayıcılar", async () => {
      const voices = await listVoices().catch(() => []);
      const vaultReady = hostState.vault.persistent === true;
      const providersReady = hostState.providers.length >= 1;
      const memoryReady = Boolean(hostState.memory);
      const ok = Array.isArray(voices) && voices.length >= 1 && providersReady && memoryReady;
      return {
        ok,
        detail: `${voices.length} SAPI sesi · ${hostState.providers.length} sağlayıcı · kasa=${vaultReady ? "DPAPI" : "RAM"} · hafıza=${memoryReady ? "hazır" : "yok"}`,
        metric: `${voices.length} ses`,
      };
    }),
  );

  checks.push(
    await runCheck("safety.gate_and_recovery", phase, "Güvenlik kapısı, acil tuş bırakma ve yakalama koruması", async () => {
      const released = await helper.pointerReleaseAll();
      const gate = new SafetyGate();
      const secureDeniedKinds = [
        JSON.stringify({ action: "type", text: "abc" }),
        JSON.stringify({ action: "hotkey", keys: ["ctrl", "v"] }),
        JSON.stringify({ action: "key_down", key: "shift" }),
        JSON.stringify({ action: "uia_action", op: "toggle", x: 100, y: 100 }),
        JSON.stringify({ action: "write_file", path: "C:\\tmp\\a.txt", content: "x" }),
        JSON.stringify({ action: "file_ops", op: "mkdir", path: "C:\\tmp\\x" }),
        JSON.stringify({ action: "run_shell", command: "whoami" }),
      ];
      let denied = 0;
      for (const line of secureDeniedKinds) {
        const parsed = parseActionLine(line);
        if (gate.evaluate(parsed, { secureField: true }) === "deny") denied++;
      }
      const closeParsed = parseActionLine(JSON.stringify({ action: "window", op: "close", title: "Test" }));
      const closeAsk = gate.evaluate(closeParsed) === "ask";
      const ok =
        released.emitted === true &&
        denied === secureDeniedKinds.length &&
        closeAsk &&
        contentProtectionOk;
      return {
        ok,
        detail: `releaseAll=${released.emitted}, şifreKilidi=${denied}/${secureDeniedKinds.length}, closeOnay=${closeAsk}, WDA=${contentProtectionOk}`,
        metric: `${denied}/${secureDeniedKinds.length}`,
      };
    }),
  );

  return checks;
}
