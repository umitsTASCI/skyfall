import type { ProviderProfile, SkyfallConfig } from "../config/schema.ts";

export interface RunBlocker {
  code: string;
  message: string;
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host.endsWith(".localhost")
  );
}

export function parseEndpoint(baseUrl: string): URL | null {
  try {
    const url = new URL(baseUrl);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

export function hostAllowed(hostname: string, allowedHosts: readonly string[]): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return allowedHosts.some((entry) => {
    const clean = entry.trim().toLowerCase().replace(/^\[|\]$/g, "");
    if (!clean) return false;
    return host === clean || host.endsWith(`.${clean}`);
  });
}

// A profile is local only when it claims to be local AND points at a loopback
// endpoint. Editing a local profile's URL to a remote host makes it cloud.
export function isLocalProfile(profile: ProviderProfile): boolean {
  const url = parseEndpoint(profile.baseUrl);
  return profile.local === true && url !== null && isLoopbackHost(url.hostname);
}

// Gateway transport manages its own provider credentials inside OpenCode, so
// Skyfall never requires its own API key for those profiles. Built-in and
// discovered profiles on "auto" also work keyless through the gateway when no
// Skyfall key is stored (direct is still preferred when a key exists). Only
// direct profiles and user-defined custom profiles need a Skyfall key unless
// they point at a loopback endpoint.
export function providerRequiresKey(profile: ProviderProfile, local: boolean): boolean {
  if (local) return false;
  if (profile.transport === "gateway") return false;
  if (profile.transport === "auto" && profile.preset !== "custom") return false;
  return true;
}

// True when an "auto" profile should start with the OpenCode gateway because
// no Skyfall API key is stored for a built-in/discovered (non-custom) remote
// provider. Local loopback profiles always stay direct.
export function autoTransportUsesGateway(
  profile: ProviderProfile,
  apiKeyConfigured: boolean,
): boolean {
  return (
    profile.transport === "auto" &&
    profile.preset !== "custom" &&
    !apiKeyConfigured &&
    !isLocalProfile(profile)
  );
}

export function getProviderBlockers(
  id: string,
  config: SkyfallConfig,
  apiKeyConfigured: boolean,
): RunBlocker[] {
  const profile = config.providers.profiles[id];
  if (!profile) {
    return [{ code: "provider_missing", message: "Active provider profile is missing." }];
  }
  const blockers: RunBlocker[] = [];
  const gateway = profile.transport === "gateway";
  // Keyless built-in/discovered "auto" profiles run through the OpenCode
  // gateway, so the direct base URL and its allowlist entry are not used.
  const gatewayRoute = gateway || autoTransportUsesGateway(profile, apiKeyConfigured);
  const url = parseEndpoint(profile.baseUrl);
  // Gateway routes are executed by OpenCode and need no direct HTTP endpoint.
  if (!url && !gatewayRoute) {
    blockers.push({
      code: "invalid_url",
      message: "Provider base URL must be a valid http(s) URL.",
    });
    return blockers;
  }
  const local = isLocalProfile(profile);
  if (!local && config.privacy.localOnly) {
    blockers.push({
      code: "local_only",
      message: "Local-only mode is enabled; cloud providers are disabled.",
    });
  }
  if (!local && config.privacy.providerConsent[id] !== true) {
    blockers.push({
      code: "consent_required",
      message: "Cloud provider consent is required before sending anything to this provider.",
    });
  }
  if (providerRequiresKey(profile, local) && !apiKeyConfigured) {
    blockers.push({
      code: "missing_api_key",
      message: "Add an API key for this provider.",
    });
  }
  if (
    !gatewayRoute &&
    url &&
    config.network.allowlistOnly &&
    !hostAllowed(url.hostname, config.network.allowedHosts)
  ) {
    blockers.push({
      code: "host_not_allowed",
      message: `Host ${url.hostname} is not in the network allowlist.`,
    });
  }
  return blockers;
}

export function getRunBlockers(
  config: SkyfallConfig,
  input: { apiKeyConfigured: boolean; helperReady: boolean },
): RunBlocker[] {
  const blockers = getProviderBlockers(config.providers.active, config, input.apiKeyConfigured);
  const mode = config.agent.mode;
  if (
    (mode === "background" || mode === "drive" || mode === "live") &&
    !input.helperReady
  ) {
    blockers.push({
      code: "helper_unavailable",
      message: "Native helper is not running; input modes are unavailable.",
    });
  }
  return blockers;
}

// Frames may only leave the machine when the profile, the global frame-sharing
// switch and (for cloud providers) explicit provider consent all agree.
export function canSendFramesToProvider(id: string, config: SkyfallConfig): boolean {
  const profile = config.providers.profiles[id];
  if (!profile) return false;
  if (profile.consentToSendFrames !== true) return false;
  if (isLocalProfile(profile)) return true;
  if (config.privacy.localOnly) return false;
  if (config.privacy.shareFramesWithCloud !== true) return false;
  return config.privacy.providerConsent[id] === true;
}
