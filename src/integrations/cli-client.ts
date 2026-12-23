export const DEFAULT_CLI_URL = "http://127.0.0.1:43110";
const DEFAULT_WAIT_SECONDS = 60;
const WAIT_POLL_MS = 500;

export interface CliIo {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

class CliError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode: number) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
  }
}

const USAGE = `Skyfall CLI — yerel köprü istemcisi

Kullanım:
  skyfall status [--json]
  skyfall run "<görev>" [--wait [saniye]] [--json]
  skyfall cancel [--json]

Seçenekler:
  --url <adres>    Sunucu adresi (varsayılan: ${DEFAULT_CLI_URL}, yalnızca loopback HTTP)
  --token <token>  Bearer token (tercihen SKYFALL_TOKEN ortam değişkeni)
  --json           Ham JSON çıktısı
  --help           Bu yardımı göster

Ortam değişkenleri:
  SKYFALL_TOKEN    Skyfall → Ayarlar → Entegrasyonlar ekranında gösterilen token (zorunlu)
  SKYFALL_URL      Sunucu adresi (isteğe bağlı)

CLI köprüsü varsayılan olarak kapalıdır; Ayarlar → Entegrasyonlar bölümünden
127.0.0.1 üzerinde etkinleştirilir.`;

interface ParsedCli {
  help: boolean;
  json: boolean;
  url: string;
  token: string;
  command: string;
  args: string[];
  wait: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCli(argv: string[], env: Record<string, string | undefined>): ParsedCli {
  let help = false;
  let json = false;
  let url = (env.SKYFALL_URL ?? DEFAULT_CLI_URL).trim();
  let explicitToken: string | undefined;
  let wait: number | null = null;
  const positional: string[] = [];

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? "";
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--url") {
      const value = argv[++index];
      if (!value) throw new CliError("--url için bir adres gerekli.", 2);
      url = value;
      continue;
    }
    if (arg.startsWith("--url=")) {
      url = arg.slice("--url=".length);
      continue;
    }
    if (arg === "--token") {
      const value = argv[++index];
      if (!value) throw new CliError("--token için bir değer gerekli.", 2);
      explicitToken = value;
      continue;
    }
    if (arg.startsWith("--token=")) {
      explicitToken = arg.slice("--token=".length);
      continue;
    }
    if (arg === "--wait") {
      const next = argv[index + 1];
      if (next !== undefined && /^\d+$/.test(next)) {
        wait = Number(next);
        index++;
      } else {
        wait = DEFAULT_WAIT_SECONDS;
      }
      if (wait < 1 || wait > 3600) {
        throw new CliError("--wait 1–3600 saniye arasında olmalı.", 2);
      }
      continue;
    }
    if (arg.startsWith("--wait=")) {
      const raw = arg.slice("--wait=".length);
      if (!/^\d+$/.test(raw)) throw new CliError("--wait bir saniye değeri almalı.", 2);
      wait = Number(raw);
      if (wait < 1 || wait > 3600) {
        throw new CliError("--wait 1–3600 saniye arasında olmalı.", 2);
      }
      continue;
    }
    if (arg === "--") {
      positional.push(...argv.slice(index + 1));
      break;
    }
    if (arg.startsWith("--")) throw new CliError(`Bilinmeyen seçenek: ${arg}`, 2);
    positional.push(arg);
  }

  if (help) {
    return { help: true, json, url, token: "", command: "", args: [], wait: null };
  }

  let normalizedUrl: string;
  try {
    const parsed = new URL(url);
    const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const loopback = hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
    if (
      parsed.protocol !== "http:" ||
      !loopback ||
      parsed.username !== "" ||
      parsed.password !== "" ||
      (parsed.pathname !== "" && parsed.pathname !== "/") ||
      parsed.search !== "" ||
      parsed.hash !== ""
    ) {
      throw new Error("unsupported");
    }
    // The bridge only accepts the literal 127.0.0.1 Host header, so normalize
    // any loopback spelling (localhost, [::1]) to the IPv4 loopback origin.
    normalizedUrl = `http://127.0.0.1:${parsed.port || "80"}`;
  } catch {
    throw new CliError(
      "Geçersiz sunucu adresi. Yalnızca loopback HTTP adresleri kullanılabilir: http://127.0.0.1:43110",
      2,
    );
  }

  const token = (explicitToken ?? env.SKYFALL_TOKEN ?? "").trim();
  const command = positional[0] ?? "";
  const args = positional.slice(1);
  return { help: false, json, url: normalizedUrl, token, command, args, wait };
}

async function requestJson(
  fetchImpl: typeof fetch,
  parsed: ParsedCli,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(`${parsed.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${parsed.token}`,
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new CliError(
      `Skyfall yerel sunucusuna ulaşılamadı (${parsed.url}). Uygulama açık mı ve entegrasyon etkin mi?`,
      1,
    );
  }
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (response.status === 401) {
    throw new CliError("Yetkisiz: SKYFALL_TOKEN eksik veya geçersiz.", 1);
  }
  if (!response.ok) {
    const reason =
      isRecord(payload) && typeof payload.error === "string"
        ? payload.error
        : `HTTP ${response.status}`;
    throw new CliError(`Sunucu isteği reddetti: ${reason}`, 1);
  }
  return payload;
}

function formatStatus(status: Record<string, unknown>): string {
  const lines: string[] = [];
  const version = typeof status.appVersion === "string" ? status.appVersion : "?";
  const mode = typeof status.mode === "string" ? status.mode : "?";
  lines.push(`Skyfall ${version} · mod: ${mode}`);
  const agent = isRecord(status.agent) ? status.agent : {};
  const running = agent.running === true;
  if (running) {
    const task = typeof agent.currentTask === "string" ? agent.currentTask : "(görev)";
    lines.push(`Ajan: çalışıyor — ${task}`);
  } else {
    lines.push("Ajan: boşta");
    const last = isRecord(agent.lastFinished) ? agent.lastFinished : null;
    if (last) {
      const parts = [
        typeof last.status === "string" ? last.status : "?",
        `${typeof last.executed === "number" ? last.executed : 0} adım`,
        `${typeof last.turns === "number" ? last.turns : 0} tur`,
      ];
      if (typeof last.message === "string" && last.message) parts.push(last.message);
      if (typeof last.error === "string" && last.error) parts.push(last.error);
      lines.push(`Son oturum: ${parts.join(" · ")}`);
    }
  }
  const providers = Array.isArray(status.providers) ? status.providers.filter(isRecord) : [];
  const active = providers.find((provider) => provider.active === true);
  if (active) {
    const blockers = Array.isArray(active.blockers)
      ? active.blockers.filter((item): item is string => typeof item === "string")
      : [];
    const readiness =
      blockers.length === 0 ? "hazır" : `engelli (${blockers.join(", ")})`;
    lines.push(
      `Sağlayıcı: ${String(active.id)} · ${String(active.model)} · ${
        active.local === true ? "yerel" : "bulut"
      } · ${readiness}`,
    );
  }
  const helper = isRecord(status.helper) ? status.helper : {};
  const killSwitch = isRecord(status.killSwitch) ? status.killSwitch : {};
  const helperLabel =
    helper.running === true
      ? helper.dryRun === true
        ? "çalışıyor (dry-run)"
        : "çalışıyor"
      : "kapalı";
  lines.push(
    `Yardımcı: ${helperLabel} · acil durdurma: ${killSwitch.armed === true ? "hazır" : "devre dışı"}`,
  );
  const privacy = isRecord(status.privacy) ? status.privacy : {};
  lines.push(
    `Gizlilik: ${privacy.localOnly === true ? "yalnızca yerel" : "bulut izinli"} · telemetri ${
      privacy.telemetry === true ? "açık" : "kapalı"
    }`,
  );
  const perception = isRecord(status.perception) ? status.perception : {};
  if (perception.active === true) {
    const fps = typeof perception.fps === "number" ? perception.fps : 0;
    const targets = typeof perception.targets === "number" ? perception.targets : 0;
    lines.push(`Algı: ${fps} FPS · ${targets} hedef`);
  }
  return lines.join("\n");
}

export async function runCli(argv: string[], io: CliIo = {}): Promise<number> {
  const out = io.stdout ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const err = io.stderr ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const env = io.env ?? process.env;
  const fetchImpl = io.fetchImpl ?? fetch;
  const sleep =
    io.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = io.now ?? (() => Date.now());

  let parsed: ParsedCli;
  try {
    parsed = parseCli(argv, env);
  } catch (error) {
    if (error instanceof CliError) {
      err(error.message);
      return error.exitCode;
    }
    err("Argümanlar okunamadı.");
    return 2;
  }
  if (parsed.help) {
    out(USAGE);
    return 0;
  }
  if (!parsed.token) {
    err(
      "SKYFALL_TOKEN gerekli. Token'ı Skyfall → Ayarlar → Entegrasyonlar sekmesinde gösterip kopyalayın.",
    );
    return 2;
  }

  try {
    if (parsed.command === "status") {
      if (parsed.args.length > 0) throw new CliError("status ek argüman almaz.", 2);
      if (parsed.wait !== null) throw new CliError("--wait yalnızca run ile kullanılır.", 2);
      const result = await requestJson(fetchImpl, parsed, "GET", "/v1/status");
      if (!isRecord(result) || !isRecord(result.status)) {
        throw new CliError("Sunucu beklenmeyen bir yanıt döndürdü.", 1);
      }
      out(parsed.json ? JSON.stringify(result) : formatStatus(result.status));
      return 0;
    }

    if (parsed.command === "run") {
      const task = parsed.args.join(" ").trim();
      if (!task) {
        throw new CliError('Görev metni gerekli. Örnek: skyfall run "Notepad\'i aç"', 2);
      }
      const result = await requestJson(fetchImpl, parsed, "POST", "/v1/run", { task });
      if (!isRecord(result) || result.accepted !== true) {
        const code = isRecord(result) && typeof result.code === "string" ? result.code : "rejected";
        const message =
          isRecord(result) && typeof result.message === "string"
            ? result.message
            : "Çalıştırma kabul edilmedi.";
        if (parsed.json) out(JSON.stringify(result));
        throw new CliError(`Çalıştırma reddedildi: ${code} — ${message}`, 1);
      }
      if (parsed.wait === null) {
        out(parsed.json ? JSON.stringify(result) : "Görev kabul edildi.");
        return 0;
      }
      const deadline = now() + parsed.wait * 1000;
      let finalStatus: Record<string, unknown> | null = null;
      for (;;) {
        const polled = await requestJson(fetchImpl, parsed, "GET", "/v1/status");
        finalStatus = isRecord(polled) && isRecord(polled.status) ? polled.status : null;
        const agent = finalStatus && isRecord(finalStatus.agent) ? finalStatus.agent : null;
        if (finalStatus && agent && agent.running !== true) break;
        if (now() >= deadline) {
          throw new CliError(`Görev ${parsed.wait} saniye içinde tamamlanmadı.`, 1);
        }
        await sleep(WAIT_POLL_MS);
      }
      if (parsed.json) out(JSON.stringify({ ok: true, ...result, status: finalStatus }));
      else out(formatStatus(finalStatus));
      return 0;
    }

    if (parsed.command === "cancel") {
      if (parsed.args.length > 0) throw new CliError("cancel ek argüman almaz.", 2);
      if (parsed.wait !== null) throw new CliError("--wait yalnızca run ile kullanılır.", 2);
      const result = await requestJson(fetchImpl, parsed, "POST", "/v1/cancel", {});
      const wasRunning = isRecord(result) && result.wasRunning === true;
      if (parsed.json) out(JSON.stringify(result));
      else out(wasRunning ? "Çalışan görev durduruluyor." : "Çalışan görev yok.");
      return 0;
    }

    if (parsed.command === "") {
      err("Komut gerekli. Yardım için: skyfall --help");
      return 2;
    }
    err(`Bilinmeyen komut: ${parsed.command}. Yardım için: skyfall --help`);
    return 2;
  } catch (error) {
    if (error instanceof CliError) {
      err(error.message);
      return error.exitCode;
    }
    err("Beklenmeyen bir hata oluştu.");
    return 1;
  }
}
