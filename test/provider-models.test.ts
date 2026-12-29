import test from "node:test";
import assert from "node:assert/strict";
import { catalogProviderFor } from "../src/desktop/renderer/provider-models.ts";
import type { DiscoveredProvider, ProviderCatalog } from "../src/providers/discovery.ts";

function provider(
  id: string,
  modelIds: string[],
  profileId?: string,
): DiscoveredProvider {
  const models = modelIds.map((modelId) => ({
    id: modelId,
    name: modelId,
    free: false,
    vision: true,
  }));
  return {
    id,
    name: id,
    baseUrl: `https://${id}.example/v1`,
    local: false,
    gatewayOnly: false,
    online: true,
    totalModels: models.length,
    models,
    ...(profileId === undefined ? {} : { profileId }),
  };
}

function catalog(providers: DiscoveredProvider[]): ProviderCatalog {
  return { generatedAt: 1000, source: "opencode", providers };
}

test("provider models: custom Base URL profiles only use their own fetched list", () => {
  // A custom profile whose id collides with a catalog provider must not inherit
  // that catalog entry before its own live list has been fetched.
  const colliding = catalog([provider("mistral", ["catalog-vision"])]);
  assert.equal(
    catalogProviderFor({ id: "mistral", preset: "custom" }, colliding),
    undefined,
  );

  // Once the host fetched models for the custom profile it marks the summary
  // with modelsSource: "fetched" and exposes the merged list by profile id.
  const fetched = catalog([provider("my-server", ["qwen2.5-vl-7b", "llama-3.2-3b"])]);
  const resolved = catalogProviderFor(
    { id: "my-server", preset: "custom", modelsSource: "fetched" },
    fetched,
  );
  assert.deepEqual(
    resolved?.models.map((model) => model.id),
    ["qwen2.5-vl-7b", "llama-3.2-3b"],
  );

  // A colliding catalog entry is replaced by the host's fetched entry, so the
  // custom profile still resolves the fetched models for that id.
  const collidingFetched = catalog([provider("mistral", ["my-custom-model"])]);
  const resolvedCollision = catalogProviderFor(
    { id: "mistral", preset: "custom", modelsSource: "fetched" },
    collidingFetched,
  );
  assert.deepEqual(
    resolvedCollision?.models.map((model) => model.id),
    ["my-custom-model"],
  );

  // Synthetic entries carry the owning profileId, so a custom profile whose id
  // is `opencode` never steals the catalog entry aliased to `opencode-zen`.
  const opencodeCollision = catalog([
    provider("opencode", ["zen-vision"]),
    provider("custom:opencode", ["my-proxy-model"], "opencode"),
  ]);
  assert.deepEqual(
    catalogProviderFor(
      { id: "opencode", preset: "custom", modelsSource: "fetched" },
      opencodeCollision,
    )?.models.map((model) => model.id),
    ["my-proxy-model"],
  );
  assert.deepEqual(
    catalogProviderFor(
      { id: "opencode-zen", preset: "opencode-zen" },
      opencodeCollision,
    )?.models.map((model) => model.id),
    ["zen-vision"],
  );

  // Fetched source without a matching catalog entry resolves safely.
  assert.equal(
    catalogProviderFor(
      { id: "missing", preset: "custom", modelsSource: "fetched" },
      fetched,
    ),
    undefined,
  );
  assert.equal(
    catalogProviderFor({ id: "my-server", preset: "custom", modelsSource: "fetched" }, undefined),
    undefined,
  );
});

test("provider models: built-in profiles keep direct and OpenCode catalog lookup", () => {
  const data = catalog([
    provider("opencode", ["zen-vision"]),
    provider("deepseek", ["deepseek-vision"]),
  ]);

  assert.equal(
    catalogProviderFor({ id: "deepseek", preset: "deepseek" }, data)?.id,
    "deepseek",
  );
  // Discovery maps the `opencode` catalog entry onto the `opencode-zen` profile.
  assert.equal(
    catalogProviderFor({ id: "opencode-zen", preset: "opencode-zen" }, data)?.id,
    "opencode",
  );
  assert.equal(
    catalogProviderFor({ id: "missing", preset: "openai" }, data),
    undefined,
  );
  assert.equal(
    catalogProviderFor({ id: "deepseek", preset: "deepseek" }, undefined),
    undefined,
  );
});
