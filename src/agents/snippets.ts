// User-authored prompt snippets ("Command Library"). Pure module shared by the
// desktop renderer, the config schema and the unit tests (no DOM or Node APIs).

export const AGENT_SNIPPET_LIMIT = 40;
export const AGENT_SNIPPET_TITLE_MAX = 60;
export const AGENT_SNIPPET_PROMPT_MAX = 4000;
export const AGENT_SNIPPET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export interface AgentSnippet {
  id: string;
  title: string;
  prompt: string;
}

export interface AgentSnippetLike {
  id?: unknown;
  title?: unknown;
  prompt?: unknown;
}

export function isValidSnippetId(value: unknown): value is string {
  return typeof value === "string" && AGENT_SNIPPET_ID_PATTERN.test(value);
}

// Titles stay on a single line and are bounded by the schema limit.
export function sanitizeSnippetTitle(value: unknown): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= AGENT_SNIPPET_TITLE_MAX) return cleaned;
  return cleaned.slice(0, AGENT_SNIPPET_TITLE_MAX).trimEnd();
}

// Prompts keep intentional line breaks (CRLF -> LF), drop control characters,
// trim trailing whitespace and collapse excessive blank lines.
export function sanitizeSnippetPrompt(value: unknown): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (cleaned.length <= AGENT_SNIPPET_PROMPT_MAX) return cleaned;
  return cleaned.slice(0, AGENT_SNIPPET_PROMPT_MAX).trimEnd();
}

export function nextSnippetId(
  existing: Iterable<string | Pick<AgentSnippetLike, "id">>,
): string {
  const ids = new Set<string>();
  for (const entry of existing) {
    if (typeof entry === "string") ids.add(entry);
    else if (entry && typeof entry.id === "string") ids.add(entry.id);
  }
  let index = 1;
  while (ids.has(`snippet-${index}`)) index += 1;
  return `snippet-${index}`;
}
