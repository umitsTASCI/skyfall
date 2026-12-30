import type { Connection, LlmImage, LlmMessage, LlmResponse, LlmToolCall, ProviderKind, ToolSpec } from '../shared/types.ts';

export class ProviderError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
  }
}

export interface ChatRequest {
  connection: Connection;
  apiKey: string | null;
  system: string;
  messages: LlmMessage[];
  tools: ToolSpec[];
  maxTokens?: number;
  signal?: AbortSignal;
}

const CHAT_TIMEOUT_MS = 150_000;
const LIST_TIMEOUT_MS = 20_000;

function authHeaders(kind: ProviderKind, apiKey: string | null): Record<string, string> {
  const key = apiKey ?? '';
  if (kind === 'anthropic') {
    return { 'x-api-key': key, 'anthropic-version': '2023-06-01' };
  }
  if (kind === 'gemini') {
    return key ? { 'x-goog-api-key': key } : {};
  }
  return key ? { Authorization: `Bearer ${key}` } : {};
}

function clip(text: string, max = 300): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

async function doFetch(url: string, init: RequestInit, timeoutMs: number, external?: AbortSignal): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs);
  const onAbort = () => ctrl.abort(new Error('cancelled'));
  if (external) {
    if (external.aborted) ctrl.abort(new Error('cancelled'));
    else external.addEventListener('abort', onAbort, { once: true });
  }
  try {
    return await fetch(url, { ...init, signal: ctrl.signal });
  } catch (e) {
    const err = e as Error & { cause?: { code?: string; message?: string } };
    if (external?.aborted) throw new ProviderError('Stopped.');
    if (err.name === 'AbortError' || /abort/i.test(err.message ?? '')) {
      throw new ProviderError('The AI provider took too long to answer. Check your connection or try again.');
    }
    const code = err.cause?.code ?? '';
    if (code === 'ENOTFOUND' || code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
      throw new ProviderError(`Could not reach ${new URL(url).host}. Check the endpoint URL and that the local server is running.`);
    }
    throw new ProviderError(`Network error while contacting the AI provider: ${clip(err.cause?.message ?? err.message ?? 'unknown', 160)}`);
  } finally {
    clearTimeout(timer);
    external?.removeEventListener('abort', onAbort);
  }
}

function describeHttpError(status: number, bodyText: string, kind: ProviderKind): string {
  let detail = '';
  try {
    const j = JSON.parse(bodyText);
    detail = j?.error?.message ?? j?.message ?? j?.error?.status ?? (typeof j?.error === 'string' ? j.error : '') ?? '';
  } catch {
    detail = bodyText;
  }
  detail = clip(String(detail || ''), 260);
  const base =
    status === 401 ? 'The provider rejected the API key (401). Check or replace the key in Settings.' :
    status === 403 ? 'The provider refused the request (403). The key may not have access to this model.' :
    status === 404 ? 'The model or endpoint was not found (404). Check the model name and endpoint URL.' :
    status === 429 ? 'The provider is rate limiting requests (429). Wait a moment and try again.' :
    status === 400 ? 'The provider rejected the request (400).' :
    status >= 500 ? `The provider had a server error (${status}). Try again shortly.` :
    `The provider returned an error (${status}).`;
  void kind;
  return detail ? `${base} ${detail}` : base;
}

async function readJsonOrThrow(res: Response, kind: ProviderKind): Promise<any> {
  const text = await res.text();
  if (!res.ok) throw new ProviderError(describeHttpError(res.status, text, kind), res.status);
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderError('The provider returned a response that was not valid JSON. Check the endpoint URL.');
  }
}

// ---- OpenAI-compatible --------------------------------------------------------

function openaiImagePart(img: LlmImage): Record<string, unknown> {
  return { type: 'image_url', image_url: { url: `data:${img.mime};base64,${img.data}` } };
}

function toOpenAiMessages(system: string, messages: LlmMessage[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  if (system) out.push({ role: 'system', content: system });
  for (const m of messages) {
    if (m.role === 'user') {
      if (m.images && m.images.length > 0) {
        const parts: Record<string, unknown>[] = [];
        if (m.text) parts.push({ type: 'text', text: m.text });
        for (const img of m.images) parts.push(openaiImagePart(img));
        out.push({ role: 'user', content: parts });
      } else {
        out.push({ role: 'user', content: m.text ?? '' });
      }
    } else if (m.role === 'assistant') {
      const msg: Record<string, unknown> = { role: 'assistant', content: m.text && m.text.length > 0 ? m.text : null };
      if (m.toolCalls && m.toolCalls.length > 0) {
        msg.tool_calls = m.toolCalls.map((tc) => ({ id: tc.id, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.args ?? {}) } }));
      }
      if (msg.content === null && !msg.tool_calls) msg.content = '';
      out.push(msg);
    } else if (m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: m.toolCallId ?? 'call_0', content: m.isError ? `ERROR: ${m.text ?? ''}` : (m.text ?? '') });
    }
  }
  return out;
}

function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return {};
}

async function chatOpenAi(req: ChatRequest): Promise<LlmResponse> {
  const url = `${req.connection.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const body: Record<string, unknown> = {
    model: req.connection.model,
    messages: toOpenAiMessages(req.system, req.messages),
    stream: false,
  };
  if (req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    body.tool_choice = 'auto';
  }
  if (req.maxTokens) body.max_tokens = req.maxTokens;
  const res = await doFetch(
    url,
    { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders('openai', req.apiKey) }, body: JSON.stringify(body) },
    CHAT_TIMEOUT_MS,
    req.signal,
  );
  const data = await readJsonOrThrow(res, 'openai');
  const choice = data?.choices?.[0];
  const msg = choice?.message ?? {};
  let text = '';
  if (typeof msg.content === 'string') text = msg.content;
  else if (Array.isArray(msg.content)) {
    text = msg.content.map((p: any) => (typeof p === 'string' ? p : p?.text ?? '')).join('');
  }
  const toolCalls: LlmToolCall[] = [];
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      const name = tc?.function?.name;
      if (typeof name !== 'string' || !name) continue;
      toolCalls.push({ id: typeof tc.id === 'string' && tc.id ? tc.id : `call_${toolCalls.length + 1}`, name, args: parseArgs(tc.function?.arguments) });
    }
  }
  // Some local servers put tool calls under a legacy "function_call" key.
  if (toolCalls.length === 0 && msg.function_call?.name) {
    toolCalls.push({ id: 'call_1', name: String(msg.function_call.name), args: parseArgs(msg.function_call.arguments) });
  }
  return {
    text: text.trim(),
    toolCalls,
    stopReason: choice?.finish_reason ?? undefined,
    usage: data?.usage ? { input: data.usage.prompt_tokens, output: data.usage.completion_tokens } : undefined,
  };
}

// ---- Anthropic ------------------------------------------------------------------

function toAnthropicMessages(messages: LlmMessage[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    if (m.role === 'user') {
      const blocks: Record<string, unknown>[] = [];
      if (m.text) blocks.push({ type: 'text', text: m.text });
      if (m.images) for (const img of m.images) blocks.push({ type: 'image', source: { type: 'base64', media_type: img.mime, data: img.data } });
      if (blocks.length === 0) blocks.push({ type: 'text', text: '(empty)' });
      out.push({ role: 'user', content: blocks });
      i++;
    } else if (m.role === 'assistant') {
      const blocks: Record<string, unknown>[] = [];
      if (m.text) blocks.push({ type: 'text', text: m.text });
      for (const tc of m.toolCalls ?? []) blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.args ?? {} });
      if (blocks.length === 0) blocks.push({ type: 'text', text: '(no content)' });
      out.push({ role: 'assistant', content: blocks });
      i++;
    } else {
      // Group consecutive tool results into one user message.
      const blocks: Record<string, unknown>[] = [];
      while (i < messages.length && messages[i].role === 'tool') {
        const t = messages[i];
        blocks.push({ type: 'tool_result', tool_use_id: t.toolCallId ?? 'call_0', content: t.isError ? `ERROR: ${t.text ?? ''}` : (t.text ?? ''), is_error: t.isError === true });
        i++;
      }
      out.push({ role: 'user', content: blocks });
    }
  }
  return out;
}

async function chatAnthropic(req: ChatRequest): Promise<LlmResponse> {
  const base = req.connection.baseUrl.replace(/\/+$/, '');
  const url = `${base}/v1/messages`;
  const body: Record<string, unknown> = {
    model: req.connection.model,
    max_tokens: req.maxTokens ?? 2048,
    system: req.system,
    messages: toAnthropicMessages(req.messages),
  };
  if (req.tools.length > 0) {
    body.tools = req.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  }
  const res = await doFetch(
    url,
    { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders('anthropic', req.apiKey) }, body: JSON.stringify(body) },
    CHAT_TIMEOUT_MS,
    req.signal,
  );
  const data = await readJsonOrThrow(res, 'anthropic');
  let text = '';
  const toolCalls: LlmToolCall[] = [];
  if (Array.isArray(data?.content)) {
    for (const block of data.content) {
      if (block?.type === 'text' && typeof block.text === 'string') text += block.text;
      else if (block?.type === 'tool_use' && typeof block.name === 'string') {
        toolCalls.push({ id: typeof block.id === 'string' && block.id ? block.id : `call_${toolCalls.length + 1}`, name: block.name, args: parseArgs(block.input) });
      }
    }
  }
  return {
    text: text.trim(),
    toolCalls,
    stopReason: data?.stop_reason ?? undefined,
    usage: data?.usage ? { input: data.usage.input_tokens, output: data.usage.output_tokens } : undefined,
  };
}

// ---- Gemini ---------------------------------------------------------------------

/** Gemini accepts an OpenAPI subset; strip JSON-schema keys it rejects. */
function sanitizeGeminiSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeGeminiSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === 'additionalProperties' || k === '$schema' || k === 'default' || k === 'title') continue;
    if (k === 'type' && typeof v === 'string') {
      out.type = v.toUpperCase();
      continue;
    }
    if (k === 'properties' && v && typeof v === 'object') {
      const props: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) props[pk] = sanitizeGeminiSchema(pv);
      out.properties = props;
      continue;
    }
    if (k === 'items') {
      out.items = sanitizeGeminiSchema(v);
      continue;
    }
    if (k === 'enum' && Array.isArray(v)) {
      out.enum = v.map((x) => String(x));
      continue;
    }
    out[k] = v;
  }
  return out;
}

function geminiParts(m: LlmMessage & { role: 'user' }): Record<string, unknown>[] {
  const parts: Record<string, unknown>[] = [];
  if (m.text) parts.push({ text: m.text });
  for (const img of m.images ?? []) parts.push({ inlineData: { mimeType: img.mime, data: img.data } });
  if (parts.length === 0) parts.push({ text: '(empty)' });
  return parts;
}

function toGeminiContents(messages: LlmMessage[]): Record<string, unknown>[] {
  const contents: Record<string, unknown>[] = [];
  let i = 0;
  while (i < messages.length) {
    const m = messages[i];
    if (m.role === 'user') {
      contents.push({ role: 'user', parts: geminiParts(m as LlmMessage & { role: 'user' }) });
      i++;
    } else if (m.role === 'assistant') {
      const parts: Record<string, unknown>[] = [];
      if (m.text) parts.push({ text: m.text });
      for (const tc of m.toolCalls ?? []) parts.push({ functionCall: { name: tc.name, args: tc.args ?? {} } });
      if (parts.length === 0) parts.push({ text: '(no content)' });
      contents.push({ role: 'model', parts });
      i++;
    } else {
      const parts: Record<string, unknown>[] = [];
      while (i < messages.length && messages[i].role === 'tool') {
        const t = messages[i];
        parts.push({ functionResponse: { name: t.toolName ?? 'tool', response: { result: t.text ?? (t.isError ? 'ERROR' : '') } } });
        i++;
      }
      contents.push({ role: 'user', parts });
    }
  }
  return contents;
}

async function chatGemini(req: ChatRequest): Promise<LlmResponse> {
  const base = req.connection.baseUrl.replace(/\/+$/, '');
  const model = req.connection.model.replace(/^models\//, '');
  const url = `${base}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const body: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: req.system }] },
    contents: toGeminiContents(req.messages),
    generationConfig: { maxOutputTokens: req.maxTokens ?? 2048 },
  };
  if (req.tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: req.tools.map((t) => {
          const params = sanitizeGeminiSchema(t.parameters) as Record<string, unknown>;
          const hasProps = params && typeof params === 'object' && params.properties && Object.keys(params.properties as object).length > 0;
          return hasProps
            ? { name: t.name, description: t.description, parameters: params }
            : { name: t.name, description: t.description };
        }),
      },
    ];
  }
  const res = await doFetch(
    url,
    { method: 'POST', headers: { 'content-type': 'application/json', ...authHeaders('gemini', req.apiKey) }, body: JSON.stringify(body) },
    CHAT_TIMEOUT_MS,
    req.signal,
  );
  const data = await readJsonOrThrow(res, 'gemini');
  const candidate = data?.candidates?.[0];
  const parts = candidate?.content?.parts ?? [];
  let text = '';
  const toolCalls: LlmToolCall[] = [];
  for (const p of parts) {
    if (typeof p?.text === 'string' && !p.thought) text += p.text;
    if (p?.functionCall?.name) {
      toolCalls.push({ id: `call_${toolCalls.length + 1}`, name: String(p.functionCall.name), args: parseArgs(p.functionCall.args) });
    }
  }
  const usage = data?.usageMetadata;
  return {
    text: text.trim(),
    toolCalls,
    stopReason: candidate?.finishReason ?? undefined,
    usage: usage ? { input: usage.promptTokenCount, output: usage.candidatesTokenCount } : undefined,
  };
}

// ---- Public API ---------------------------------------------------------------

export async function chat(req: ChatRequest): Promise<LlmResponse> {
  if (!req.connection.model) throw new ProviderError('No model is selected for this connection.');
  if (req.connection.kind === 'anthropic') return chatAnthropic(req);
  if (req.connection.kind === 'gemini') return chatGemini(req);
  return chatOpenAi(req);
}

export async function listModels(kind: ProviderKind, baseUrl: string, apiKey: string | null): Promise<string[]> {
  const base = baseUrl.replace(/\/+$/, '');
  if (!base) throw new ProviderError('Enter the endpoint URL first.');
  let url: string;
  if (kind === 'anthropic') url = `${base}/v1/models?limit=100`;
  else if (kind === 'gemini') url = `${base}/v1beta/models?pageSize=200`;
  else url = `${base}/models`;
  const res = await doFetch(url, { method: 'GET', headers: authHeaders(kind, apiKey) }, LIST_TIMEOUT_MS);
  const data = await readJsonOrThrow(res, kind);
  const ids: string[] = [];
  if (kind === 'gemini') {
    for (const m of data?.models ?? []) {
      const name = String(m?.name ?? '').replace(/^models\//, '');
      const methods: string[] = m?.supportedGenerationMethods ?? [];
      if (name && (methods.length === 0 || methods.includes('generateContent'))) ids.push(name);
    }
  } else {
    const arr = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
    for (const m of arr) {
      const id = typeof m === 'string' ? m : String(m?.id ?? m?.name ?? '');
      if (id) ids.push(id.replace(/^models\//, ''));
    }
  }
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

export async function transcribeCloud(
  connection: Connection,
  apiKey: string | null,
  wav: Buffer,
  model: string,
  language: string,
): Promise<string> {
  if (connection.kind !== 'openai') {
    throw new ProviderError('Cloud speech-to-text needs an OpenAI-compatible connection with an audio transcription endpoint. Pick one in Settings, or use local Whisper.');
  }
  const url = `${connection.baseUrl.replace(/\/+$/, '')}/audio/transcriptions`;
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'speech.wav');
  form.append('model', model || 'whisper-1');
  form.append('response_format', 'json');
  if (language && language !== 'auto') form.append('language', language);
  const res = await doFetch(url, { method: 'POST', headers: authHeaders('openai', apiKey), body: form }, 90_000);
  const data = await readJsonOrThrow(res, 'openai');
  const text = typeof data?.text === 'string' ? data.text : '';
  return text.trim();
}
