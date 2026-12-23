import type { PlannerProvider, ProviderPrompt } from "./types.ts";

// Deterministic local provider used by evals and tests; never touches the network.
export class ScriptedProvider implements PlannerProvider {
  readonly id = "scripted";
  readonly model = "scripted-1";
  readonly supportsVision = false;
  readonly prompts: ProviderPrompt[] = [];
  private readonly scripts: string[];
  private readonly chunkSize: number;

  constructor(scripts: string | string[], chunkSize = 7) {
    this.scripts = Array.isArray(scripts) ? [...scripts] : [scripts];
    this.chunkSize = chunkSize;
  }

  async *stream(prompt: ProviderPrompt): AsyncIterable<string> {
    this.prompts.push(prompt);
    const script = this.scripts.shift() ?? "";
    for (let index = 0; index < script.length; index += this.chunkSize) {
      if (prompt.signal?.aborted) return;
      yield script.slice(index, index + this.chunkSize);
    }
  }
}
