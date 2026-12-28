import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { foldText, foldWithMap } from "../reflex/reflex.ts";

export class VoiceError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "VoiceError";
    this.code = code;
  }
}

export function resolveVoiceScript(name: string): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), name);
}

export function defaultPowerShellPath(): string {
  if (process.env.SKYFALL_POWERSHELL_PATH) return process.env.SKYFALL_POWERSHELL_PATH;
  const root = process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows";
  const full = join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return existsSync(full) ? full : "powershell.exe";
}

// Minimal environment for the PowerShell voice bridges: no tokens, keys or
// unrelated variables are forwarded to the child process.
export function bridgeEnv(): NodeJS.ProcessEnv {
  const allow = [
    "SystemRoot",
    "WINDIR",
    "PATH",
    "PATHEXT",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "PSModulePath",
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const key of allow) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

// Collapse whitespace/control characters and cap length. Used for both speech
// output and local transcripts so odd control bytes never reach SAPI or events.
export function normalizeSpeechText(value: unknown, maxLength = 1000): string {
  if (typeof value !== "string") return "";
  let out = "";
  let pendingSpace = false;
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      code < 32 ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x200b ||
      code === 0xfeff ||
      /\s/.test(ch)
    ) {
      pendingSpace = out.length > 0;
      continue;
    }
    if (pendingSpace) {
      out += " ";
      pendingSpace = false;
      if (out.length >= maxLength) break;
    }
    out += ch;
    if (out.length >= maxLength) break;
  }
  return out.trim().slice(0, maxLength);
}

// Whisper emits non-speech annotations on silence, noise or background audio
// ("[BLANK_AUDIO]", "[...müzik çalıyor...]", "(music)") and resumes with stock
// credit lines on silent clips. Strip those so noise never becomes a command.
const NON_SPEECH_ANNOTATION_RE =
  /^(?:[\s.…♪♫*\-–—_,;:!?]*|.*(?:blank|silence|noise|music|m[uü]zik|applause|alk[ıi][şs]|laughter|laughing|laughs|inaudible|static|crosstalk|sigh|sighs|cough|coughing|beep|beeping|background|sounds?|speaking|foreign|click|clicking|typing|ringing|♪|♫|музык|тишин|шум|смех).*)$/i;
const PAREN_ANNOTATION_RE = /\(([^()]{0,120})\)/g;
const STAR_ANNOTATION_RE = /\*([^*]{1,120})\*/g;
const STOCK_TRANSCRIPT_RE = new RegExp(
  "^(?:" +
    [
      "bu dizinin betimlemesi\\b.*",
      "sesli betimleme derne[ğg]i\\b.*",
      "altyaz[ıi]\\s*[:.]?\\s*m\\.?\\s*k\\.?",
      "amara\\.org\\b.*",
      "(?:subtitles?|transcribed|translated)\\s+(?:by|provided by)\\b.*",
      "(?:thank you|thanks) for watching[.!]?",
      "(?:please )?subscribe\\b.*",
      "с[пт]асибо за просмотр[.!]?",
      "подпишитесь на канал.*",
      "продолжение следует[.!…]*",
    ].join("|") +
    ")$",
  "i",
);
const REPEATED_TOKEN_RE = /^(\p{L}{1,24})(?:[\s,.;:!?]+\1){2,}[.!?…]*$/iu;

export function cleanTranscriptText(value: unknown, maxLength = 1000): string {
  let text = normalizeSpeechText(value, Math.max(maxLength * 2, 2000));
  if (!text) return "";
  // Square brackets are Whisper's standard non-speech marker.
  text = text.replace(/\[[^\[\]]{0,120}\]/g, " ");
  text = text.replace(PAREN_ANNOTATION_RE, (whole, inner: string) =>
    NON_SPEECH_ANNOTATION_RE.test(inner) ? " " : whole,
  );
  text = text.replace(STAR_ANNOTATION_RE, (whole, inner: string) =>
    NON_SPEECH_ANNOTATION_RE.test(inner) ? " " : whole,
  );
  text = normalizeSpeechText(text, maxLength);
  if (!text) return "";
  if (STOCK_TRANSCRIPT_RE.test(text)) return "";
  if (REPEATED_TOKEN_RE.test(text)) return "";
  return text;
}

// Detects the configured wake word at the start of a local transcript
// (Turkish diacritics and case folded) and returns the command without it.
// A word that merely starts with the wake word ("skyfallx") does not match.
export function extractWakeCommand(
  transcript: string,
  wakeWord: string,
): { hadWakeWord: boolean; command: string } {
  const cleanTranscript = normalizeSpeechText(transcript, 1000);
  const cleanWake = normalizeSpeechText(wakeWord, 60);
  if (!cleanWake) return { hadWakeWord: false, command: cleanTranscript };
  const folded = foldWithMap(cleanTranscript);
  const wake = foldText(cleanWake);
  if (!wake || !folded.folded.startsWith(wake)) {
    return { hadWakeWord: false, command: cleanTranscript };
  }
  const after = folded.folded.slice(wake.length);
  if (after.length > 0 && /^[\p{L}\p{N}_]/u.test(after)) {
    return { hadWakeWord: false, command: cleanTranscript };
  }
  const originalStart = folded.map[wake.length];
  const rawRest = originalStart === undefined ? "" : cleanTranscript.slice(originalStart);
  const command = normalizeSpeechText(rawRest.replace(/^[\s,.;:!?'’\-–—]+/u, ""), 1000);
  return { hadWakeWord: true, command };
}
