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
