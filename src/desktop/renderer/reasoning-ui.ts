import type { ReasoningEffort } from "../../config/schema.ts";

export type { ReasoningEffort };

export const REASONING_EFFORTS: readonly ReasoningEffort[] = [
  "auto",
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
];

export type ReasoningFamily =
  | "openrouter"
  | "nvidia"
  | "anthropic"
  | "gemini"
  | "openai"
  | "generic";

export interface ReasoningSupportInfo {
  family: ReasoningFamily;
  hintKey: string;
}

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return (
    typeof value === "string" &&
    REASONING_EFFORTS.includes(value as ReasoningEffort)
  );
}

function hostnameOf(baseUrl: string | undefined): string {
  if (!baseUrl) return "";
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function describeReasoningSupport(info: {
  id?: string;
  preset?: string;
  baseUrl?: string;
  model?: string;
}): ReasoningSupportInfo {
  const host = hostnameOf(info.baseUrl);
  const preset = (info.preset ?? "").toLowerCase();
  const id = (info.id ?? "").toLowerCase();
  const model = (info.model ?? "").toLowerCase();

  if (host === "openrouter.ai" || host.endsWith(".openrouter.ai") || preset === "openrouter") {
    return { family: "openrouter", hintKey: "reasoning.hint.openrouter" };
  }
  if (
    host === "integrate.api.nvidia.com" ||
    host.endsWith(".nvidia.com") ||
    preset === "nvidia" ||
    model.includes("nemotron")
  ) {
    return { family: "nvidia", hintKey: "reasoning.hint.nvidia" };
  }
  if (
    preset === "anthropic" ||
    id === "anthropic" ||
    host === "api.anthropic.com" ||
    model.includes("claude")
  ) {
    return { family: "anthropic", hintKey: "reasoning.hint.anthropic" };
  }
  if (
    host === "generativelanguage.googleapis.com" ||
    preset === "google" ||
    model.includes("gemini")
  ) {
    return { family: "gemini", hintKey: "reasoning.hint.gemini" };
  }
  if (
    host === "api.openai.com" ||
    preset === "openai" ||
    /(?:^|\/)(?:o1|o3|o4|gpt-5)(?:[-.]|$)/i.test(model)
  ) {
    return { family: "openai", hintKey: "reasoning.hint.openai" };
  }
  return { family: "generic", hintKey: "reasoning.hint.generic" };
}
