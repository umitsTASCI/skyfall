import type { ProviderSummary } from "../bridge.ts";
import type { DiscoveredProvider, ProviderCatalog } from "../../providers/discovery.ts";

// Model lists are resolved from the catalog state for built-in providers. A
// user-added Base URL profile is self-contained: it must never inherit model
// gating from an OpenCode catalog entry that happens to share its id. Once its
// live list is fetched, the host merges that list into catalog.providers and
// marks the summary with modelsSource: "fetched", so the UI can list those
// models exactly like catalog models.
export function catalogProviderFor(
  provider: Pick<ProviderSummary, "id" | "preset" | "modelsSource">,
  catalog: ProviderCatalog | undefined,
): DiscoveredProvider | undefined {
  if (!catalog) return undefined;
  if (provider.preset === "custom") {
    if (provider.modelsSource !== "fetched") return undefined;
    return (
      catalog.providers.find((item) => item.profileId === provider.id) ??
      catalog.providers.find((item) => item.profileId === undefined && item.id === provider.id)
    );
  }
  const direct = catalog.providers.find((item) => item.id === provider.id);
  if (direct) return direct;
  if (provider.preset === "opencode-zen") {
    return catalog.providers.find((item) => item.id === "opencode");
  }
  return undefined;
}
