// Skyfall shared domain types (main, preload, renderer, tests).

export type Mode = 'dry-run' | 'guide' | 'background' | 'drive' | 'live';
export const MODES: Mode[] = ['dry-run', 'guide', 'background', 'drive', 'live'];

export type ThemePref = 'system' | 'light' | 'dark';
export type Accent = 'azure' | 'violet' | 'aqua' | 'rose';
export type UiLanguage = 'en' | 'tr';

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowInfo {
  hwnd: string;
  title: string;
  process: string;
  pid: number;
  bounds: Rect;
}

export interface DisplayInfo {
  id: string;
  label: string;
  primary: boolean;
  bounds: Rect;
  scaleFactor: number;
}

export interface FocusedInfo {
  role: string;
  name: string;
  value?: string;
  password: boolean;
  hwnd?: string;
}

export interface UiElement {
  id: string; // n1, n2, ... assigned by the helper for the latest scan
  num: number;
  role: string;
  name: string;
  value?: string;
  bounds: Rect; // physical screen pixels
  enabled: boolean;
  focused: boolean;
  password: boolean;
  patterns: string[];
}

export interface UiSnapshot {
  hwnd: string;
  title: string;
  process: string;
  elements: UiElement[];
  texts: string[];
  focused?: FocusedInfo | null;
  truncated: boolean;
  scannedAt: number;
}

// ---- Providers -------------------------------------------------------------

export type ProviderKind = 'openai' | 'anthropic' | 'gemini';

export interface Connection {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  model: string;
  keyId?: string; // reference into the encrypted vault; never the key itself
  vision: boolean; // the model accepts images
  createdAt: number;
}

export interface ConnectionView extends Connection {
  hasKey: boolean;
  isLocal: boolean;
}

export interface ConnectionInput {
  id?: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  model: string;
  apiKey?: string; // plaintext only travels renderer -> main once, then encrypted
  vision: boolean;
}

export interface LlmImage {
  mime: string;
  data: string; // base64, no data: prefix
}

export interface LlmToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface LlmMessage {
  role: 'user' | 'assistant' | 'tool';
  text?: string;
  images?: LlmImage[];
  toolCalls?: LlmToolCall[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
}

export interface LlmResponse {
  text: string;
  toolCalls: LlmToolCall[];
  stopReason?: string;
  usage?: { input?: number; output?: number };
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

// ---- Settings & stored data -----------------------------------------------

export type SttEngine = 'auto' | 'local' | 'cloud' | 'off';

export interface SttSettings {
  engine: SttEngine;
  language: string; // 'auto' or ISO-639-1
  cloudModel: string;
  cloudConnectionId: string | null;
}

export interface Settings {
  schema: 1;
  onboardingComplete: boolean;
  language: UiLanguage;
  theme: ThemePref;
  accent: Accent;
  mode: Mode;
  connections: Connection[];
  activeConnectionId: string | null;
  localOnly: boolean;
  cloudVisionConsent: boolean;
  audioConsent: boolean;
  approvals: 'risky' | 'all';
  maxSteps: number;
  showNumbers: boolean;
  captureBorder: boolean;
  speakReplies: boolean;
  speechVoice: string;
  speechRate: number;
  stt: SttSettings;
  pttShortcut: string; // "Control+Space" or "" for off
  quickBarShortcut: string; // "Control+Shift+Space" or ""
  customInstructions: string;
  memoriesEnabled: boolean;
  minimizeToTray: boolean;
  launchAtLogin: boolean;
  checkUpdates: boolean;
}

export interface MemoryItem {
  id: string;
  text: string;
  createdAt: number;
}

export interface Routine {
  id: string;
  name: string;
  prompt: string;
  mode: Mode;
  createdAt: number;
  lastRunAt?: number;
}

export interface RoutineInput {
  id?: string;
  name: string;
  prompt: string;
  mode: Mode;
}

export interface HistoryEntry {
  id: string;
  prompt: string;
  mode: Mode;
  status: TaskStatus;
  result?: string;
  error?: string;
  startedAt: number;
  endedAt: number;
  turns: number;
  toolCalls: number;
  boundApp?: string;
}

// ---- Tasks ----------------------------------------------------------------

export type TaskStatus = 'running' | 'awaiting-approval' | 'done' | 'stopped' | 'error';

export interface PlanStep {
  title: string;
  status: 'pending' | 'active' | 'done' | 'failed';
}

export interface TaskEvent {
  id: string;
  ts: number;
  kind: 'user' | 'assistant' | 'tool' | 'annotation' | 'info' | 'error' | 'answer' | 'question' | 'approval';
  title?: string;
  text: string;
  tool?: string;
  ok?: boolean;
  meta?: Record<string, string | number | boolean | null>;
}

export interface TaskRun {
  id: string;
  prompt: string;
  mode: Mode;
  status: TaskStatus;
  boundWindow: WindowInfo | null;
  events: TaskEvent[];
  plan: PlanStep[];
  result?: string;
  error?: string;
  startedAt: number;
  endedAt?: number;
  turns: number;
  toolCalls: number;
  pendingApproval?: ApprovalRequest | null;
  usage?: { input: number; output: number };
}

export interface ApprovalRequest {
  id: string;
  kind: 'confirm' | 'question';
  title: string;
  body: string;
  detail?: string;
  approveLabel?: string;
  denyLabel?: string;
  timeoutMs: number;
  options?: string[];
  placeholder?: string;
  tool: string;
  createdAt: number;
  expiresAt: number;
}

// ---- Overlay --------------------------------------------------------------

export interface OverlayNumber {
  num: number;
  rect: Rect; // overlay-relative DIP
}

export type AnnotationKind = 'ring' | 'box' | 'arrow' | 'label' | 'spotlight' | 'step';

export interface OverlayAnnotation {
  id: string;
  kind: AnnotationKind;
  rect?: Rect;
  from?: { x: number; y: number };
  to?: { x: number; y: number };
  label?: string;
  text?: string;
  index?: number;
  total?: number;
  tone?: 'brand' | 'warm' | 'danger';
  expiresAt?: number;
}

export interface OverlayState {
  mode: Mode | null;
  active: boolean;
  capture: { rect: Rect; label: string; tone: 'brand' | 'guide' | 'warm' } | null;
  numbers: OverlayNumber[];
  annotations: OverlayAnnotation[];
  hud: { kind: 'listening' | 'thinking' | 'acting'; text: string } | null;
  answer: { id: string; ok: boolean; title: string; text: string; expiresAt: number } | null;
  armed: boolean;
}

// ---- Voice & local services -----------------------------------------------

export interface VoiceState {
  listening: boolean;
  target: 'composer' | 'task' | null;
  transcribing: boolean;
  lastError?: string | null;
}

export interface WhisperStatus {
  installed: boolean;
  downloading: boolean;
  progress: number; // 0..100
  message?: string;
}

export interface UpdateInfo {
  available: boolean;
  current: string;
  latest: string;
  url: string;
  notes?: string;
}

export interface AppStatus {
  version: string;
  armed: boolean;
  running: boolean;
  canResume: boolean;
  task: TaskRun | null;
  boundWindow: WindowInfo | null;
  voice: VoiceState;
  whisper: WhisperStatus;
  helperReady: boolean;
  helperError?: string | null;
  activeConnectionId: string | null;
  lastScreenshotAt: number | null;
  update?: UpdateInfo | null;
  platform: string;
}

export interface Bootstrap {
  settings: Settings;
  connections: ConnectionView[];
  memories: MemoryItem[];
  routines: Routine[];
  history: HistoryEntry[];
  status: AppStatus;
  displays: DisplayInfo[];
}

// ---- API contract (preload -> main) ---------------------------------------

export type SettingsPatch = Partial<
  Pick<
    Settings,
    | 'language'
    | 'theme'
    | 'accent'
    | 'mode'
    | 'localOnly'
    | 'cloudVisionConsent'
    | 'audioConsent'
    | 'approvals'
    | 'maxSteps'
    | 'showNumbers'
    | 'captureBorder'
    | 'speakReplies'
    | 'speechVoice'
    | 'speechRate'
    | 'stt'
    | 'pttShortcut'
    | 'quickBarShortcut'
    | 'customInstructions'
    | 'memoriesEnabled'
    | 'minimizeToTray'
    | 'launchAtLogin'
    | 'checkUpdates'
  >
> & { onboardingComplete?: boolean };

export interface TaskStartInput {
  prompt: string;
  mode?: Mode;
}

export interface VoiceStartInput {
  target: 'composer' | 'task';
}

export type AppEvent =
  | { type: 'bootstrap'; payload: Bootstrap }
  | { type: 'task'; payload: TaskRun | null }
  | { type: 'status'; payload: AppStatus }
  | { type: 'toast'; payload: { kind: 'info' | 'success' | 'error'; text: string } }
  | { type: 'voice'; payload: VoiceState }
  | { type: 'transcript'; payload: { text: string; target: 'composer' | 'task' } }
  | { type: 'download'; payload: WhisperStatus }
  | { type: 'screenshot'; payload: { dataUrl: string; ts: number } | null }
  | { type: 'overlay'; payload: OverlayState }
  | { type: 'confirm'; payload: ApprovalRequest | null }
  | { type: 'bar'; payload: { shown: boolean } }
  | { type: 'record'; payload: { jobId: number; stop?: boolean } };

export interface SkyfallApi {
  invoke(method: string, payload?: unknown): Promise<unknown>;
  onEvent(listener: (event: AppEvent) => void): () => void;
  platform: string;
}

// Convenience for renderer event payloads.
export const IPC_INVOKE = 'skyfall:invoke';
export const IPC_EVENT = 'skyfall:event';
