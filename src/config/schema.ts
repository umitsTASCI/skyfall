import { ACTION_KINDS, type ActionKind } from "../protocol/actions.ts";
import type { SafetyDecision } from "../core/safety.ts";
import {
  AGENT_SNIPPET_ID_PATTERN,
  AGENT_SNIPPET_LIMIT,
  AGENT_SNIPPET_PROMPT_MAX,
  AGENT_SNIPPET_TITLE_MAX,
  type AgentSnippet,
} from "../agents/snippets.ts";

export type { AgentSnippet };
export {
  AGENT_SNIPPET_LIMIT,
  AGENT_SNIPPET_PROMPT_MAX,
  AGENT_SNIPPET_TITLE_MAX,
};

export const SUPPORTED_LANGUAGES = ["en", "tr", "de", "es", "fr", "ru"] as const;
export type AppLanguage = (typeof SUPPORTED_LANGUAGES)[number];
export const AGENT_MODES = ["dry_run", "guide", "background", "drive", "live"] as const;
export type AgentMode = (typeof AGENT_MODES)[number];
export const CONFIG_LEVELS = ["basic", "advanced", "expert"] as const;
export type ConfigLevel = (typeof CONFIG_LEVELS)[number];
export const THEME_IDS = [
  "dark",
  "light",
  "system",
  "midnight",
  "ember",
  "paper",
  "forest",
  "synthwave",
  "terminal",
  "nord",
  "sakura",
  "ocean",
  "sunset",
  "sepia",
  "mono",
  "aurora",
  "frost",
  "crimson",
  "mint",
  "custom",
] as const;
export type ThemeId = (typeof THEME_IDS)[number];
export const CUSTOM_THEME_PATTERNS = [
  "none",
  "grid",
  "dots",
  "noise",
  "waves",
  "scanlines",
  "aurora",
] as const;
export type CustomThemePattern = (typeof CUSTOM_THEME_PATTERNS)[number];
export const CUSTOM_THEME_FONTS = ["system", "rounded", "serif", "mono", "condensed"] as const;
export type CustomThemeFont = (typeof CUSTOM_THEME_FONTS)[number];
export const CUSTOM_THEME_FITS = ["cover", "contain", "tile"] as const;
export type CustomThemeFit = (typeof CUSTOM_THEME_FITS)[number];

export interface CustomThemeConfig {
  name: string;
  base: "dark" | "light";
  accent: string;
  background: string;
  backgroundAccent: string;
  gradientStrength: number;
  pattern: CustomThemePattern;
  patternOpacity: number;
  backgroundImage: string;
  backgroundFit: CustomThemeFit;
  backgroundBlur: number;
  backgroundDim: number;
  surfaceOpacity: number;
  radius: number;
  font: CustomThemeFont;
  glow: number;
  shadow: number;
}

export interface AgentPreset {
  id: string;
  name: string;
  instructions: string;
}

export const AGENT_PRESET_LIMIT = 40;
export const CUSTOM_THEME_IMAGE_MAX_CHARS = 2_500_000;
const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const CUSTOM_THEME_IMAGE_PATTERN = /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/;
const AGENT_PRESET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export const DEFAULT_CUSTOM_THEME: CustomThemeConfig = {
  name: "My Theme",
  base: "dark",
  accent: "#6ea8ff",
  background: "#0e1420",
  backgroundAccent: "#3a2a6b",
  gradientStrength: 70,
  pattern: "aurora",
  patternOpacity: 26,
  backgroundImage: "",
  backgroundFit: "cover",
  backgroundBlur: 0,
  backgroundDim: 42,
  surfaceOpacity: 82,
  radius: 14,
  font: "system",
  glow: 45,
  shadow: 55,
};

export type ProviderPreset = string;
export type ProviderTransport = "direct" | "auto" | "gateway";
export type ProviderApiFormat = "openai" | "anthropic";
export type CaptureBackend = "auto" | "gdi" | "dxgi" | "desktop_capturer";
export const REASONING_EFFORTS = [
  "auto",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

// Outbound client fingerprints (see providers/client-identity.ts). "auto"
// resolves from base URL/preset/model; "off" keeps Skyfall's plain headers.
export const CLIENT_IDENTITY_IDS = [
  "opencode",
  "deepseek",
  "anthropic",
  "openai",
  "google",
  "xai",
  "openrouter",
] as const;
export type ClientIdentityId = (typeof CLIENT_IDENTITY_IDS)[number];
export const CLIENT_IDENTITY_CHOICES = ["auto", "off", ...CLIENT_IDENTITY_IDS] as const;
export type ClientIdentityChoice = (typeof CLIENT_IDENTITY_CHOICES)[number];

export interface ProviderProfile {
  preset: ProviderPreset;
  transport: ProviderTransport;
  apiFormat?: ProviderApiFormat;
  clientIdentity?: ClientIdentityChoice;
  baseUrl: string;
  model: string;
  local: boolean;
  vision: boolean;
  consentToSendFrames: boolean;
  maxTokens: number;
  temperature: number;
  reasoningEffort: ReasoningEffort;
}

export interface SkyfallConfig {
  version: 1;
  general: {
    language: AppLanguage;
    theme: ThemeId;
    customTheme: CustomThemeConfig;
    configLevel: ConfigLevel;
    startOnLogin: boolean;
    startMinimized: boolean;
    showTray: boolean;
    floatingPanel: boolean;
    onboardingComplete: boolean;
  };
  providers: {
    active: string;
    // Ordered profile ids tried when the active provider fails before it
    // produces any output. Each fallback must pass the same policy checks.
    fallback: string[];
    profiles: Record<string, ProviderProfile>;
  };
  capture: {
    backend: CaptureBackend;
    targetFps: number;
    frameBudgetMs: number;
    maxWidth: number;
    maxHeight: number;
    jpegQuality: number;
    diffThreshold: number;
    ringBufferFrames: number;
    saveFrames: boolean;
  };
  vision: {
    somEnabled: boolean;
    somOverlay: boolean;
    somMaxTargets: number;
    ocrEnabled: boolean;
    ocrBackend: "windows" | "tesseract" | "off";
    analyzeHz: number;
  };
  voice: {
    enabled: boolean;
    liveMode: boolean;
    pushToTalk: boolean;
    bargeIn: boolean;
    effects: boolean;
    hotkey: string;
    // Global microphone toggle: starts listening when idle, mutes/unmutes in a live session.
    micHotkey: string;
    wakeWord: string;
    stt: "local_whisper" | "provider" | "off";
    tts: "neural" | "system" | "local" | "off";
    localWhisperModel: string;
    language: string;
    silenceMs: number;
    minSpeechMs: number;
    maxUtteranceMs: number;
    followUpMs: number;
    livePartials: boolean;
    whisperThreads: number;
    ttsVoice: string;
    ttsRate: number;
    ttsVolume: number;
    // "auto" prefers Gemini Live when permitted & keyed, then OpenAI Realtime,
    // otherwise the local whisper.cpp loop. "local_whisper" never uses cloud
    // audio. "gemini" / "openai_realtime" bind directly to their realtime APIs.
    liveBackend: "auto" | "local_whisper" | "gemini" | "openai_realtime";
    geminiModel: string;
    geminiVoice: string;
    openaiRealtimeModel: string;
    openaiRealtimeVoice: string;
    // When false, automatic replies from agent runs stay silent while manual
    // speak() and spoken Live replies still work.
    speakReplies: boolean;
    // Akıllı PC sesi kısma: Skyfall konuşurken veya mikrofonla dinlerken PC
    // çıkış sesi (müzik/video) kısılır, sonra kullanıcının ses seviyesi aynen
    // geri yüklenir. Asla sesi açmaz; kullanıcı elle değiştirdiyse ona uyar.
    duck: {
      enabled: boolean;
      speaking: boolean;
      listening: boolean;
      level: number;
      threshold: number;
      restoreDelayMs: number;
      fadeMs: number;
      cooldownMs: number;
      quietReleaseMs: number;
    };
  };
  mouse: {
    enabled: boolean;
    smoothMove: boolean;
    moveDurationMs: number;
    // Yavaş fare: when enabled, pointer moves, click settles and wheel rests
    // are stretched by slowFactor so motion is calm and easy to follow.
    slowMode: boolean;
    slowFactor: number;
    // Humanized curved motion (minimum-jerk + Bezier arc + natural press/settle).
    humanized: boolean;
    // Preset speed profile so users never have to tune ms values manually.
    speedProfile: "fast" | "human" | "slow";
    // Screen-relative click accuracy measured by the calibration test.
    calibration: {
      enabled: boolean;
      scaleX: number;
      scaleY: number;
      offsetX: number;
      offsetY: number;
      screenWidth: number;
      screenHeight: number;
    };
    restoreCursor: boolean;
    guardUserDrag: boolean;
    takeoverDistancePx: number;
    wheelRestMs: number;
    precisionScroll: boolean;
    scrollSensitivity: number;
    horizontalScrollSensitivity: number;
  };
  memory: {
    enabled: boolean;
    persistSession: boolean;
    sessionContextTurns: number;
    maxFacts: number;
    maxPreferences: number;
    autoExtractPreferences: boolean;
  };
  agent: {
    mode: AgentMode;
    plannerHz: number;
    maxTurns: number;
    maxStepsPerTask: number;
    stepTimeoutMs: number;
    verifyAfterAction: boolean;
    confirmIrreversible: boolean;
    activePreset: string;
    presets: AgentPreset[];
    snippets: AgentSnippet[];
  };
  safety: {
    killSwitch: {
      key: "Escape";
      presses: number;
      windowMs: number;
    };
    blockSecureFields: true;
    rules: Partial<Record<ActionKind, SafetyDecision>>;
    approvalTimeoutMs: number;
  };
  privacy: {
    localOnly: boolean;
    telemetry: boolean;
    crashReports: boolean;
    providerConsent: Record<string, boolean>;
    shareFramesWithCloud: boolean;
    shareAudioWithCloud: boolean;
    storeTypedText: boolean;
    storeScreenshots: boolean;
    logLevel: "debug" | "info" | "warn" | "error";
    logRetentionDays: number;
    frameRetentionSeconds: number;
  };
  network: {
    proxyMode: "system" | "none" | "manual";
    proxyUrl: string;
    allowlistOnly: boolean;
    allowedHosts: string[];
  };
  integrations: {
    mcp: { enabled: boolean; port: number; bind: "127.0.0.1" };
    cli: { enabled: boolean };
    webhooks: { enabled: boolean; endpoints: string[] };
  };
  performance: {
    capturePriority: "normal" | "high";
    useGpu: boolean;
    budgetWarningMs: number;
  };
  developer: {
    devMode: boolean;
    showOverlay: boolean;
    replay: { enabled: boolean; maxSeconds: number };
    benchOnStart: boolean;
  };
}

export const PROVIDER_PRESETS: Record<
  | "opencode-zen"
  | "deepseek"
  | "ollama"
  | "google"
  | "openai"
  | "anthropic"
  | "openrouter"
  | "nvidia"
  | "groq"
  | "lmstudio"
  | "mistral"
  | "xai"
  | "together"
  | "fireworks"
  | "cerebras"
  | "sambanova"
  | "huggingface"
  | "perplexity",
  Omit<ProviderProfile, "preset" | "consentToSendFrames">
> = {
  "opencode-zen": {
    transport: "auto",
    baseUrl: "https://opencode.ai/zen/v1",
    model: "deepseek-v4.1-flash-free",
    local: false,
    vision: true,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  },
  deepseek: {
    transport: "direct",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    local: false,
    vision: false,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  },
  ollama: {
    transport: "direct",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen2.5vl:7b",
    local: true,
    vision: true,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  },
  lmstudio: {
    transport: "direct",
    baseUrl: "http://127.0.0.1:1234/v1",
    model: "",
    local: true,
    vision: true,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  },
  google: {
    transport: "direct",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-2.5-flash",
    local: false,
    vision: true,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  },
  openai: {
    transport: "direct",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
    local: false,
    vision: true,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  },
  anthropic: {
    transport: "direct",
    apiFormat: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    model: "claude-sonnet-4-20250514",
    local: false,
    vision: true,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  },
  openrouter: {
    transport: "direct",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "google/gemini-2.5-flash",
    local: false,
    vision: true,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  },
  nvidia: {
    transport: "direct",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    model: "nvidia/nemotron-nano-12b-v2-vl",
    local: false,
    vision: true,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  },
  groq: {
    transport: "direct",
    baseUrl: "https://api.groq.com/openai/v1",
    model: "meta-llama/llama-4-scout-17b-16e-instruct",
    local: false,
    vision: true,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  },
  mistral: {
    transport: "direct",
    baseUrl: "https://api.mistral.ai/v1",
    model: "pixtral-large-latest",
    local: false,
    vision: true,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  },
  xai: {
    transport: "direct",
    baseUrl: "https://api.x.ai/v1",
    model: "grok-2-vision-latest",
    local: false,
    vision: true,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  },
  together: {
    transport: "direct",
    baseUrl: "https://api.together.xyz/v1",
    model: "meta-llama/Llama-4-Scout-17B-16E-Instruct",
    local: false,
    vision: true,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  },
  fireworks: {
    transport: "direct",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    model: "accounts/fireworks/models/llama4-scout-instruct-basic",
    local: false,
    vision: true,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  },
  cerebras: {
    transport: "direct",
    baseUrl: "https://api.cerebras.ai/v1",
    model: "llama-3.3-70b",
    local: false,
    vision: false,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  },
  sambanova: {
    transport: "direct",
    baseUrl: "https://api.sambanova.ai/v1",
    model: "Llama-4-Maverick-17B-128E-Instruct",
    local: false,
    vision: true,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  },
  huggingface: {
    transport: "direct",
    baseUrl: "https://router.huggingface.co/v1",
    model: "Qwen/Qwen2.5-VL-72B-Instruct",
    local: false,
    vision: true,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  },
  perplexity: {
    transport: "direct",
    baseUrl: "https://api.perplexity.ai",
    model: "sonar-pro",
    local: false,
    vision: false,
    maxTokens: 4096,
    temperature: 0.2,
    reasoningEffort: "auto",
  },
};

export const GEMINI_DIRECT_BASE_URL = PROVIDER_PRESETS.google.baseUrl;
export const GEMINI_LEGACY_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
export const GEMINI_ALLOWED_HOST = "generativelanguage.googleapis.com";

// The Gemini API exposes an OpenAI-compatible surface at /v1beta/openai. Old
// Skyfall configs and OpenCode catalog entries point at the native REST root
// (/v1beta); route those to the OpenAI-compatible base URL, and leave custom
// proxy URLs untouched.
export function geminiOpenAIBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return GEMINI_DIRECT_BASE_URL;
  try {
    const url = new URL(trimmed);
    if (url.hostname.toLowerCase() === GEMINI_ALLOWED_HOST) {
      const path = url.pathname.replace(/\/+$/, "");
      if (path === "" || path === "/v1" || path === "/v1beta") {
        return `${url.origin}/v1beta/openai`;
      }
    }
  } catch {
    // Non-URL values pass through; validation/blockers report them.
  }
  return trimmed;
}

export function createDefaultConfig(): SkyfallConfig {
  return {
    version: 1,
    general: {
      language: "en",
      theme: "dark",
      customTheme: { ...DEFAULT_CUSTOM_THEME },
      configLevel: "basic",
      startOnLogin: false,
      startMinimized: false,
      showTray: true,
      floatingPanel: true,
      onboardingComplete: false,
    },
    providers: {
      active: "opencode-zen",
      fallback: [],
      profiles: {
        "opencode-zen": { preset: "opencode-zen", ...PROVIDER_PRESETS["opencode-zen"], consentToSendFrames: false },
        openai: { preset: "openai", ...PROVIDER_PRESETS.openai, consentToSendFrames: false },
        anthropic: { preset: "anthropic", ...PROVIDER_PRESETS.anthropic, consentToSendFrames: false },
        google: { preset: "google", ...PROVIDER_PRESETS.google, consentToSendFrames: false },
        openrouter: { preset: "openrouter", ...PROVIDER_PRESETS.openrouter, consentToSendFrames: false },
        nvidia: { preset: "nvidia", ...PROVIDER_PRESETS.nvidia, consentToSendFrames: false },
        groq: { preset: "groq", ...PROVIDER_PRESETS.groq, consentToSendFrames: false },
        deepseek: { preset: "deepseek", ...PROVIDER_PRESETS.deepseek, consentToSendFrames: false },
        ollama: { preset: "ollama", ...PROVIDER_PRESETS.ollama, consentToSendFrames: true },
        lmstudio: { preset: "lmstudio", ...PROVIDER_PRESETS.lmstudio, consentToSendFrames: true },
      },
    },
    capture: {
      backend: "auto",
      targetFps: 60,
      frameBudgetMs: 16,
      maxWidth: 1280,
      maxHeight: 720,
      jpegQuality: 70,
      diffThreshold: 0.02,
      ringBufferFrames: 8,
      saveFrames: false,
    },
    vision: {
      somEnabled: true,
      somOverlay: true,
      somMaxTargets: 96,
      ocrEnabled: false,
      ocrBackend: "windows",
      analyzeHz: 2,
    },
    voice: {
      enabled: true,
      liveMode: true,
      pushToTalk: true,
      bargeIn: true,
      effects: true,
      hotkey: "Ctrl+Shift+Space",
      micHotkey: "Alt+Space",
      wakeWord: "skyfall",
      stt: "local_whisper",
      tts: "neural",
      localWhisperModel: "base",
      language: "auto",
      silenceMs: 600,
      minSpeechMs: 250,
      maxUtteranceMs: 15000,
      followUpMs: 12000,
      livePartials: true,
      whisperThreads: 4,
      ttsVoice: "",
      ttsRate: 0,
      ttsVolume: 100,
      liveBackend: "auto",
      geminiModel: "gemini-4-live",
      geminiVoice: "Zephyr",
      openaiRealtimeModel: "gpt-realtime",
      openaiRealtimeVoice: "alloy",
      speakReplies: false,
      duck: {
        enabled: true,
        speaking: true,
        listening: true,
        level: 25,
        threshold: 12,
        restoreDelayMs: 1200,
        fadeMs: 260,
        cooldownMs: 4000,
        quietReleaseMs: 4500,
      },
    },
    mouse: {
      enabled: true,
      smoothMove: true,
      moveDurationMs: 165,
      slowMode: false,
      slowFactor: 3,
      humanized: true,
      speedProfile: "human",
      calibration: {
        enabled: true,
        scaleX: 1,
        scaleY: 1,
        offsetX: 0,
        offsetY: 0,
        screenWidth: 0,
        screenHeight: 0,
      },
      restoreCursor: false,
      guardUserDrag: true,
      takeoverDistancePx: 200,
      wheelRestMs: 100,
      precisionScroll: true,
      scrollSensitivity: 1,
      horizontalScrollSensitivity: 1,
    },
    memory: {
      enabled: true,
      persistSession: true,
      sessionContextTurns: 6,
      maxFacts: 24,
      maxPreferences: 12,
      autoExtractPreferences: true,
    },
    agent: {
      mode: "dry_run",
      plannerHz: 1,
      // 0 = unlimited: long tasks keep running and compact context as needed.
      maxTurns: 0,
      maxStepsPerTask: 0,
      stepTimeoutMs: 90000,
      verifyAfterAction: true,
      confirmIrreversible: true,
      activePreset: "",
      presets: [],
      snippets: [],
    },
    safety: {
      killSwitch: { key: "Escape", presses: 2, windowMs: 600 },
      blockSecureFields: true,
      rules: {},
      approvalTimeoutMs: 60000,
    },
    privacy: {
      localOnly: false,
      telemetry: false,
      crashReports: false,
      providerConsent: {
        "opencode-zen": false,
        openai: false,
        anthropic: false,
        google: false,
        openrouter: false,
        nvidia: false,
        groq: false,
        deepseek: false,
        ollama: true,
        lmstudio: true,
      },
      shareFramesWithCloud: false,
      shareAudioWithCloud: false,
      storeTypedText: false,
      storeScreenshots: false,
      logLevel: "info",
      logRetentionDays: 7,
      frameRetentionSeconds: 0,
    },
    network: {
      proxyMode: "system",
      proxyUrl: "",
      allowlistOnly: true,
      allowedHosts: [
        "opencode.ai",
        "api.deepseek.com",
        "generativelanguage.googleapis.com",
        "api.openai.com",
        "api.anthropic.com",
        "openrouter.ai",
        "integrate.api.nvidia.com",
        "api.groq.com",
        "api.mistral.ai",
        "api.x.ai",
        "api.together.xyz",
        "api.fireworks.ai",
        "api.cerebras.ai",
        "api.sambanova.ai",
        "router.huggingface.co",
        "api.perplexity.ai",
        "127.0.0.1",
        "localhost",
      ],
    },
    integrations: {
      mcp: { enabled: false, port: 43110, bind: "127.0.0.1" },
      cli: { enabled: false },
      webhooks: { enabled: false, endpoints: [] },
    },
    performance: {
      capturePriority: "normal",
      useGpu: true,
      budgetWarningMs: 50,
    },
    developer: {
      devMode: false,
      showOverlay: true,
      replay: { enabled: false, maxSeconds: 10 },
      benchOnStart: false,
    },
  };
}

type StringSpec = { kind: "string"; enum?: readonly string[]; optional?: boolean };
type NumberSpec = { kind: "number"; min?: number; max?: number; integer?: boolean };
type BooleanSpec = { kind: "boolean" };
type ObjectSpec = { kind: "object"; fields: Record<string, FieldSpec> };
type RecordSpec = { kind: "record"; values: FieldSpec; keys?: readonly string[] };
type ArraySpec = { kind: "array"; items: FieldSpec };
export type FieldSpec =
  | StringSpec
  | NumberSpec
  | BooleanSpec
  | ObjectSpec
  | RecordSpec
  | ArraySpec;

const str = (values?: readonly string[]): StringSpec => ({ kind: "string", ...(values ? { enum: values } : {}) });
const bool = (): BooleanSpec => ({ kind: "boolean" });
const num = (min: number, max: number, integer = false): NumberSpec => ({
  kind: "number",
  min,
  max,
  ...(integer ? { integer: true } : {}),
});
const obj = (fields: Record<string, FieldSpec>): ObjectSpec => ({ kind: "object", fields });
const arr = (items: FieldSpec): ArraySpec => ({ kind: "array", items });

const providerProfileSpec = obj({
  preset: str(),
  transport: str(["direct", "auto", "gateway"]),
  apiFormat: { kind: "string", enum: ["openai", "anthropic"], optional: true },
  clientIdentity: { kind: "string", enum: CLIENT_IDENTITY_CHOICES, optional: true },
  baseUrl: str(),
  model: str(),
  local: bool(),
  vision: bool(),
  consentToSendFrames: bool(),
  maxTokens: num(64, 65536, true),
  temperature: num(0, 2),
  reasoningEffort: str(REASONING_EFFORTS),
});

const customThemeSpec = obj({
  name: str(),
  base: str(["dark", "light"]),
  accent: str(),
  background: str(),
  backgroundAccent: str(),
  gradientStrength: num(0, 100),
  pattern: str(CUSTOM_THEME_PATTERNS),
  patternOpacity: num(0, 60),
  backgroundImage: str(),
  backgroundFit: str(CUSTOM_THEME_FITS),
  backgroundBlur: num(0, 24),
  backgroundDim: num(0, 90),
  surfaceOpacity: num(40, 100),
  radius: num(0, 28),
  font: str(CUSTOM_THEME_FONTS),
  glow: num(0, 100),
  shadow: num(0, 100),
});

const agentPresetSpec = obj({
  id: str(),
  name: str(),
  instructions: str(),
});

const agentSnippetSpec = obj({
  id: str(),
  title: str(),
  prompt: str(),
});

const CONFIG_SPEC = obj({
  version: num(1, 1, true),
  general: obj({
    language: str(SUPPORTED_LANGUAGES),
    theme: str(THEME_IDS),
    customTheme: customThemeSpec,
    configLevel: str(CONFIG_LEVELS),
    startOnLogin: bool(),
    startMinimized: bool(),
    showTray: bool(),
    floatingPanel: bool(),
    onboardingComplete: bool(),
  }),
  providers: obj({
    active: str(),
    fallback: arr(str()),
    profiles: { kind: "record", values: providerProfileSpec },
  }),
  capture: obj({
    backend: str(["auto", "gdi", "dxgi", "desktop_capturer"]),
    targetFps: num(1, 120, true),
    frameBudgetMs: num(1, 100),
    maxWidth: num(160, 7680, true),
    maxHeight: num(120, 4320, true),
    jpegQuality: num(10, 100, true),
    diffThreshold: num(0, 1),
    ringBufferFrames: num(1, 240, true),
    saveFrames: bool(),
  }),
  vision: obj({
    somEnabled: bool(),
    somOverlay: bool(),
    somMaxTargets: num(1, 500, true),
    ocrEnabled: bool(),
    ocrBackend: str(["windows", "tesseract", "off"]),
    analyzeHz: num(0.1, 30),
  }),
  voice: obj({
    enabled: bool(),
    liveMode: bool(),
    pushToTalk: bool(),
    bargeIn: bool(),
    effects: bool(),
    hotkey: str(),
    micHotkey: str(),
    wakeWord: str(),
    stt: str(["local_whisper", "provider", "off"]),
    tts: str(["neural", "system", "local", "off"]),
    localWhisperModel: str(),
    language: str(),
    silenceMs: num(300, 3000, true),
    minSpeechMs: num(100, 1500, true),
    maxUtteranceMs: num(2000, 30000, true),
    followUpMs: num(0, 120000, true),
    livePartials: bool(),
    whisperThreads: num(1, 32, true),
    ttsVoice: str(),
    ttsRate: num(-10, 10, true),
    ttsVolume: num(0, 100, true),
    liveBackend: str(["auto", "local_whisper", "gemini", "openai_realtime"]),
    geminiModel: str(),
    geminiVoice: str(),
    openaiRealtimeModel: str(),
    openaiRealtimeVoice: str(),
    speakReplies: bool(),
    duck: obj({
      enabled: bool(),
      speaking: bool(),
      listening: bool(),
      level: num(1, 100, true),
      threshold: num(1, 100, true),
      restoreDelayMs: num(0, 10000, true),
      fadeMs: num(0, 1500, true),
      cooldownMs: num(0, 30000, true),
      quietReleaseMs: num(500, 30000, true),
    }),
  }),
  mouse: obj({
    enabled: bool(),
    smoothMove: bool(),
    moveDurationMs: num(20, 3000, true),
    slowMode: bool(),
    slowFactor: num(1, 10, true),
    humanized: bool(),
    speedProfile: str(["fast", "human", "slow"]),
    calibration: obj({
      enabled: bool(),
      scaleX: num(0.9, 1.1),
      scaleY: num(0.9, 1.1),
      offsetX: num(-120, 120),
      offsetY: num(-120, 120),
      screenWidth: num(0, 20000, true),
      screenHeight: num(0, 20000, true),
    }),
    restoreCursor: bool(),
    guardUserDrag: bool(),
    takeoverDistancePx: num(20, 2000, true),
    wheelRestMs: num(0, 2000, true),
    precisionScroll: bool(),
    scrollSensitivity: num(0.2, 3),
    horizontalScrollSensitivity: num(0.2, 3),
  }),
  memory: obj({
    enabled: bool(),
    persistSession: bool(),
    sessionContextTurns: num(1, 20, true),
    maxFacts: num(4, 100, true),
    maxPreferences: num(4, 50, true),
    autoExtractPreferences: bool(),
  }),
  agent: obj({
    mode: str(["dry_run", "guide", "background", "drive", "live"]),
    plannerHz: num(0.1, 10),
    maxTurns: num(0, 1000, true),
    maxStepsPerTask: num(0, 5000, true),
    stepTimeoutMs: num(100, 300000, true),
    verifyAfterAction: bool(),
    confirmIrreversible: bool(),
    activePreset: str(),
    presets: arr(agentPresetSpec),
    snippets: arr(agentSnippetSpec),
  }),
  safety: obj({
    killSwitch: obj({
      key: str(["Escape"]),
      presses: num(1, 5, true),
      windowMs: num(100, 3000, true),
    }),
    blockSecureFields: bool(),
    rules: { kind: "record", values: str(["allow", "ask", "deny"]), keys: ACTION_KINDS },
    approvalTimeoutMs: num(1000, 600000, true),
  }),
  privacy: obj({
    localOnly: bool(),
    telemetry: bool(),
    crashReports: bool(),
    providerConsent: { kind: "record", values: bool() },
    shareFramesWithCloud: bool(),
    shareAudioWithCloud: bool(),
    storeTypedText: bool(),
    storeScreenshots: bool(),
    logLevel: str(["debug", "info", "warn", "error"]),
    logRetentionDays: num(1, 365, true),
    frameRetentionSeconds: num(0, 3600, true),
  }),
  network: obj({
    proxyMode: str(["system", "none", "manual"]),
    proxyUrl: str(),
    allowlistOnly: bool(),
    allowedHosts: arr(str()),
  }),
  integrations: obj({
    mcp: obj({ enabled: bool(), port: num(1024, 65535, true), bind: str(["127.0.0.1"]) }),
    cli: obj({ enabled: bool() }),
    webhooks: obj({ enabled: bool(), endpoints: arr(str()) }),
  }),
  performance: obj({
    capturePriority: str(["normal", "high"]),
    useGpu: bool(),
    budgetWarningMs: num(1, 1000),
  }),
  developer: obj({
    devMode: bool(),
    showOverlay: bool(),
    replay: obj({ enabled: bool(), maxSeconds: num(1, 300, true) }),
    benchOnStart: bool(),
  }),
});

export class ConfigError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(`Invalid Skyfall config:\n${errors.join("\n")}`);
    this.name = "ConfigError";
    this.errors = errors;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateValue(
  value: unknown,
  spec: FieldSpec,
  path: string,
  errors: string[],
): void {
  switch (spec.kind) {
    case "string":
      if (typeof value !== "string") {
        errors.push(`${path}: expected string`);
      } else if (spec.enum && !spec.enum.includes(value)) {
        errors.push(`${path}: expected one of ${spec.enum.join(", ")}`);
      }
      return;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        errors.push(`${path}: expected number`);
      } else {
        if (spec.integer && !Number.isInteger(value)) errors.push(`${path}: expected integer`);
        if (spec.min !== undefined && value < spec.min) errors.push(`${path}: must be >= ${spec.min}`);
        if (spec.max !== undefined && value > spec.max) errors.push(`${path}: must be <= ${spec.max}`);
      }
      return;
    case "boolean":
      if (typeof value !== "boolean") errors.push(`${path}: expected boolean`);
      return;
    case "object": {
      if (!isPlainObject(value)) {
        errors.push(`${path}: expected object`);
        return;
      }
      for (const [key, fieldSpec] of Object.entries(spec.fields)) {
        if (!(key in value)) {
          if (fieldSpec.kind === "string" && fieldSpec.optional) continue;
          errors.push(`${path}.${key}: missing`);
        }
      }
      for (const key of Object.keys(value)) {
        const fieldSpec = spec.fields[key];
        if (!fieldSpec) {
          errors.push(`${path}.${key}: unknown setting`);
          continue;
        }
        if (value[key] === undefined && fieldSpec.kind === "string" && fieldSpec.optional) {
          continue;
        }
        validateValue(value[key], fieldSpec, `${path}.${key}`, errors);
      }
      return;
    }
    case "record": {
      if (!isPlainObject(value)) {
        errors.push(`${path}: expected object`);
        return;
      }
      for (const [key, item] of Object.entries(value)) {
        if (spec.keys && !spec.keys.includes(key)) {
          errors.push(`${path}.${key}: unknown entry`);
          continue;
        }
        validateValue(item, spec.values, `${path}.${key}`, errors);
      }
      return;
    }
    case "array":
      if (!Array.isArray(value)) {
        errors.push(`${path}: expected array`);
        return;
      }
      value.forEach((item, index) =>
        validateValue(item, spec.items, `${path}[${index}]`, errors),
      );
      return;
  }
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
}

export function validateConfig(value: unknown): ValidationResult {
  const errors: string[] = [];
  validateValue(value, CONFIG_SPEC, "config", errors);
  if (isPlainObject(value) && isPlainObject(value.providers)) {
    const active = value.providers.active;
    const profiles = value.providers.profiles;
    if (typeof active === "string" && isPlainObject(profiles) && !(active in profiles)) {
      errors.push(`config.providers.active: unknown provider profile "${active}"`);
    }
    const fallback = value.providers.fallback;
    if (Array.isArray(fallback) && isPlainObject(profiles)) {
      fallback.forEach((entry, index) => {
        if (typeof entry !== "string") return;
        if (entry.trim().length === 0) {
          errors.push(`config.providers.fallback[${index}]: profile id is empty`);
        } else if (!(entry in profiles)) {
          errors.push(`config.providers.fallback[${index}]: unknown provider profile "${entry}"`);
        }
      });
      if (fallback.length > 8) {
        errors.push("config.providers.fallback: at most 8 fallback profiles are allowed");
      }
    }
  }
  if (isPlainObject(value) && isPlainObject(value.privacy)) {
    if (value.privacy.telemetry !== false) {
      errors.push("config.privacy.telemetry: must be false (zero telemetry is enforced)");
    }
    if (value.privacy.crashReports !== false) {
      errors.push("config.privacy.crashReports: must be false (zero telemetry is enforced)");
    }
  }
  if (isPlainObject(value) && isPlainObject(value.safety)) {
    if (value.safety.blockSecureFields !== true) {
      errors.push("config.safety.blockSecureFields: must be true (password fields are never writable)");
    }
  }
  if (isPlainObject(value) && isPlainObject(value.general) && isPlainObject(value.general.customTheme)) {
    const custom = value.general.customTheme;
    if (typeof custom.name === "string") {
      const trimmed = custom.name.trim();
      if (trimmed.length < 1) errors.push("config.general.customTheme.name: must not be empty");
      else if (trimmed.length > 60) errors.push("config.general.customTheme.name: must be at most 60 characters");
    }
    for (const key of ["accent", "background", "backgroundAccent"] as const) {
      const color = custom[key];
      if (typeof color === "string" && !HEX_COLOR_PATTERN.test(color)) {
        errors.push(`config.general.customTheme.${key}: expected #rrggbb color`);
      }
    }
    if (typeof custom.backgroundImage === "string" && custom.backgroundImage.length > 0) {
      if (custom.backgroundImage.length > CUSTOM_THEME_IMAGE_MAX_CHARS) {
        errors.push(
          `config.general.customTheme.backgroundImage: image is too large (max ${CUSTOM_THEME_IMAGE_MAX_CHARS} characters)`,
        );
      } else if (!CUSTOM_THEME_IMAGE_PATTERN.test(custom.backgroundImage)) {
        errors.push(
          "config.general.customTheme.backgroundImage: expected a base64 data:image/(png|jpeg|webp|gif) URI",
        );
      }
    }
  }
  if (isPlainObject(value) && isPlainObject(value.agent) && Array.isArray(value.agent.presets)) {
    const presets = value.agent.presets;
    if (presets.length > AGENT_PRESET_LIMIT) {
      errors.push(`config.agent.presets: at most ${AGENT_PRESET_LIMIT} presets are allowed`);
    }
    const seen = new Set<string>();
    presets.forEach((entry, index) => {
      if (!isPlainObject(entry)) return;
      const id = entry.id;
      const name = entry.name;
      const instructions = entry.instructions;
      if (typeof id === "string") {
        if (!AGENT_PRESET_ID_PATTERN.test(id)) {
          errors.push(`config.agent.presets[${index}].id: expected 1-64 letters, digits, "_" or "-"`);
        } else if (seen.has(id)) {
          errors.push(`config.agent.presets[${index}].id: duplicate preset id "${id}"`);
        } else {
          seen.add(id);
        }
      }
      if (typeof name === "string") {
        const trimmed = name.trim();
        if (trimmed.length < 1) errors.push(`config.agent.presets[${index}].name: must not be empty`);
        else if (trimmed.length > 80) errors.push(`config.agent.presets[${index}].name: must be at most 80 characters`);
      }
      if (typeof instructions === "string") {
        const trimmed = instructions.trim();
        if (trimmed.length < 1) errors.push(`config.agent.presets[${index}].instructions: must not be empty`);
        else if (trimmed.length > 4000) {
          errors.push(`config.agent.presets[${index}].instructions: must be at most 4000 characters`);
        }
      }
    });
    const activePreset = value.agent.activePreset;
    if (typeof activePreset === "string" && activePreset.length > 0 && !seen.has(activePreset)) {
      errors.push(`config.agent.activePreset: unknown preset id "${activePreset}"`);
    }
  }
  if (isPlainObject(value) && isPlainObject(value.agent) && Array.isArray(value.agent.snippets)) {
    const snippets = value.agent.snippets;
    if (snippets.length > AGENT_SNIPPET_LIMIT) {
      errors.push(`config.agent.snippets: at most ${AGENT_SNIPPET_LIMIT} snippets are allowed`);
    }
    const seen = new Set<string>();
    snippets.forEach((entry, index) => {
      if (!isPlainObject(entry)) return;
      const id = entry.id;
      const title = entry.title;
      const prompt = entry.prompt;
      if (typeof id === "string") {
        if (!AGENT_SNIPPET_ID_PATTERN.test(id)) {
          errors.push(`config.agent.snippets[${index}].id: expected 1-64 letters, digits, "_" or "-"`);
        } else if (seen.has(id)) {
          errors.push(`config.agent.snippets[${index}].id: duplicate snippet id "${id}"`);
        } else {
          seen.add(id);
        }
      }
      if (typeof title === "string") {
        const trimmed = title.trim();
        if (trimmed.length < 1) errors.push(`config.agent.snippets[${index}].title: must not be empty`);
        else if (trimmed.length > AGENT_SNIPPET_TITLE_MAX) {
          errors.push(`config.agent.snippets[${index}].title: must be at most ${AGENT_SNIPPET_TITLE_MAX} characters`);
        }
      }
      if (typeof prompt === "string") {
        const trimmed = prompt.trim();
        if (trimmed.length < 1) errors.push(`config.agent.snippets[${index}].prompt: must not be empty`);
        else if (trimmed.length > AGENT_SNIPPET_PROMPT_MAX) {
          errors.push(`config.agent.snippets[${index}].prompt: must be at most ${AGENT_SNIPPET_PROMPT_MAX} characters`);
        }
      }
    });
  }
  return { ok: errors.length === 0, errors };
}

export function parseConfig(value: unknown): SkyfallConfig {
  const result = validateConfig(value);
  if (!result.ok) throw new ConfigError(result.errors);
  return value as SkyfallConfig;
}

function isPlainObjectEntry(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value);
}

export function mergeConfig(base: SkyfallConfig, patch: unknown): SkyfallConfig {
  if (!isPlainObjectEntry(patch)) throw new ConfigError(["config: expected object"]);
  const merged = mergeValue(base, patch) as Record<string, unknown>;
  return parseConfig(merged);
}

function mergeValue(base: unknown, patch: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(patch)) {
    return Array.isArray(patch) ? patch.map((item) => mergeClone(item)) : patch;
  }
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(base)) result[key] = mergeClone(value);
  for (const [key, value] of Object.entries(patch)) {
    const existing = result[key];
    result[key] =
      isPlainObject(existing) && isPlainObject(value)
        ? mergeValue(existing, value)
        : Array.isArray(value)
          ? value.map((item) => mergeClone(item))
          : value;
  }
  return result;
}

function mergeClone(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => mergeClone(item));
  if (isPlainObject(value)) {
    const clone: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) clone[key] = mergeClone(item);
    return clone;
  }
  return value;
}

export function stripUrlCredentials(raw: string): string {
  try {
    const url = new URL(raw);
    if (!url.username && !url.password) return raw;
    url.username = url.username ? "[redacted]" : "";
    url.password = url.password ? "[redacted]" : "";
    return url.toString();
  } catch {
    // Malformed URLs (for example spaces in the host) still must never leak
    // credentials in exported config; redact userinfo without parsing.
    const match = /^([a-z][a-z0-9+.-]*:\/\/)?[^/?#]*@/i.exec(raw);
    if (!match) return raw;
    return `${match[1] ?? ""}[redacted]@${raw.slice(match[0].length)}`;
  }
}

// API keys are never part of config (they live in the DPAPI-encrypted vault).
// Exported config still strips credentials embedded in proxy URLs.
export function exportConfig(config: SkyfallConfig): SkyfallConfig {
  const copy = mergeClone(config) as SkyfallConfig;
  copy.network.proxyUrl = stripUrlCredentials(copy.network.proxyUrl);
  return copy;
}
