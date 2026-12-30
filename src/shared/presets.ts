import type { ProviderKind } from './types.ts';

export interface ProviderPreset {
  id: string;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  needsKey: boolean;
  vision: boolean;
  local: boolean;
  hint?: string;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  { id: 'openai', name: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', needsKey: true, vision: true, local: false },
  { id: 'anthropic', name: 'Anthropic (Claude)', kind: 'anthropic', baseUrl: 'https://api.anthropic.com', needsKey: true, vision: true, local: false },
  { id: 'gemini', name: 'Google Gemini', kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', needsKey: true, vision: true, local: false },
  { id: 'openrouter', name: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', needsKey: true, vision: true, local: false },
  { id: 'groq', name: 'Groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1', needsKey: true, vision: true, local: false },
  { id: 'deepseek', name: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com/v1', needsKey: true, vision: false, local: false },
  { id: 'mistral', name: 'Mistral', kind: 'openai', baseUrl: 'https://api.mistral.ai/v1', needsKey: true, vision: true, local: false },
  { id: 'xai', name: 'xAI (Grok)', kind: 'openai', baseUrl: 'https://api.x.ai/v1', needsKey: true, vision: true, local: false },
  { id: 'together', name: 'Together AI', kind: 'openai', baseUrl: 'https://api.together.xyz/v1', needsKey: true, vision: true, local: false },
  { id: 'fireworks', name: 'Fireworks AI', kind: 'openai', baseUrl: 'https://api.fireworks.ai/inference/v1', needsKey: true, vision: true, local: false },
  { id: 'cerebras', name: 'Cerebras', kind: 'openai', baseUrl: 'https://api.cerebras.ai/v1', needsKey: true, vision: false, local: false },
  { id: 'nvidia', name: 'NVIDIA NIM', kind: 'openai', baseUrl: 'https://integrate.api.nvidia.com/v1', needsKey: true, vision: true, local: false },
  { id: 'perplexity', name: 'Perplexity', kind: 'openai', baseUrl: 'https://api.perplexity.ai', needsKey: true, vision: false, local: false },
  { id: 'ollama', name: 'Ollama (local)', kind: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', needsKey: false, vision: true, local: true, hint: 'Runs on this PC. Pick a vision model such as a Qwen-VL build for screen tasks.' },
  { id: 'lmstudio', name: 'LM Studio (local)', kind: 'openai', baseUrl: 'http://127.0.0.1:1234/v1', needsKey: false, vision: true, local: true, hint: 'Start the local server in LM Studio, then fetch models.' },
  { id: 'llamacpp', name: 'llama.cpp server (local)', kind: 'openai', baseUrl: 'http://127.0.0.1:8080/v1', needsKey: false, vision: true, local: true, hint: 'Point at a running llama-server instance.' },
  { id: 'custom', name: 'Custom OpenAI-compatible', kind: 'openai', baseUrl: '', needsKey: false, vision: true, local: false, hint: 'Any endpoint that speaks /chat/completions.' },
];

export function presetById(id: string): ProviderPreset | undefined {
  return PROVIDER_PRESETS.find((p) => p.id === id);
}

export function isLocalUrl(url: string): boolean {
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h === '0.0.0.0' || h.endsWith('.localhost');
  } catch {
    return false;
  }
}
