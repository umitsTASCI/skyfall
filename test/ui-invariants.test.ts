import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TAB_MIN_LEVEL } from "../src/desktop/renderer/config-ux.ts";
import { ACTION_KINDS } from "../src/protocol/actions.ts";

// Static contract checks between the Electron renderer sources, their HTML
// documents and the design-system stylesheets. These catch missing IDs,
// CSP regressions, unstyled dynamic markup and settings-tab drift without
// needing a display server.

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const RENDERER_DIR = join(ROOT, "src", "desktop", "renderer");

function read(name: string): string {
  return readFileSync(join(RENDERER_DIR, name), "utf8");
}

const mainHtml = read("index.html");
const mainCss = read("styles.css");
const rendererTs = read("renderer.ts");
const calibrationUiTs = read("calibration-ui.ts");
const combinedRendererTs = `${rendererTs}\n${calibrationUiTs}`;
const panelHtml = read("panel.html");
const panelCss = read("panel.css");
const panelTs = read("panel.ts");
const overlayHtml = read("overlay.html");
const overlayCss = read("overlay.css");
const overlayTs = read("overlay.ts");
const overlayPreloadTs = readFileSync(
  join(ROOT, "src", "desktop", "overlay-preload.cts"),
  "utf8",
);

function htmlIds(html: string): string[] {
  return [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1] ?? "");
}

function assertUniqueIds(html: string, label: string): void {
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const id of htmlIds(html)) {
    if (seen.has(id)) duplicates.push(id);
    seen.add(id);
  }
  assert.deepEqual(duplicates, [], `${label} contains duplicate ids`);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasClassSelector(css: string, className: string): boolean {
  return new RegExp(`\\.${escapeRegExp(className)}(?![A-Za-z0-9_-])`).test(css);
}

function hasHiddenRule(css: string): boolean {
  return /\[hidden\]\s*\{[^}]*display\s*:\s*none\s*!important/s.test(css);
}

function byIdLiterals(source: string): string[] {
  return [...source.matchAll(/byId(?:<[^>]*>)?\(\s*"([^"]+)"\s*\)/g)].map(
    (match) => match[1] ?? "",
  );
}

function runtimeIdLiterals(source: string): string[] {
  return [...source.matchAll(/\.id\s*=\s*"([^"]+)"/g)].map((match) => match[1] ?? "");
}

function getElementByIdLiterals(source: string): string[] {
  return [...source.matchAll(/getElementById\(\s*"([^"]+)"\s*\)/g)].map(
    (match) => match[1] ?? "",
  );
}

function querySelectorIdLiterals(source: string): string[] {
  return [...source.matchAll(/querySelector(?:All)?(?:<[^>]*>)?\(\s*"#([A-Za-z0-9_-]+)/g)].map(
    (match) => match[1] ?? "",
  );
}

function definedCssClasses(html: string): Set<string> {
  const classes = new Set<string>();
  for (const match of html.matchAll(/\bclass="([^"]+)"/g)) {
    for (const token of (match[1] ?? "").split(/\s+/)) {
      if (token) classes.add(token);
    }
  }
  return classes;
}

function emittedRendererClasses(source: string): Set<string> {
  const classes = new Set<string>();
  const add = (literal: string): void => {
    for (const token of literal.split(/\s+/)) {
      if (/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/i.test(token)) classes.add(token);
    }
  };
  for (const match of source.matchAll(/\bh\(\s*"[a-z0-9]+"\s*,\s*"([^"]+)"/g)) {
    add(match[1] ?? "");
  }
  for (const match of source.matchAll(/\bh\(\s*"[a-z0-9]+"\s*,\s*`([^`]+)`/g)) {
    add((match[1] ?? "").replace(/\$\{[^}]*\}/g, " "));
  }
  for (const match of source.matchAll(/class(?:Name)?\s*=\s*"([^"]+)"/g)) {
    add(match[1] ?? "");
  }
  for (const match of source.matchAll(/classList\.(?:add|toggle|remove)\(\s*"([^"]+)"/g)) {
    add(match[1] ?? "");
  }
  return classes;
}

function assertLockedCsp(html: string, label: string): void {
  const match = html.match(/http-equiv="Content-Security-Policy"[\s\S]*?content="([^"]+)"/);
  assert.ok(match, `${label}: CSP meta tag missing`);
  const csp = match[1] ?? "";
  for (const directive of [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ]) {
    assert.ok(csp.includes(directive), `${label}: CSP missing "${directive}"`);
  }
  assert.ok(!csp.includes("unsafe-inline"), `${label}: CSP allows unsafe-inline`);
  assert.ok(!csp.includes("unsafe-eval"), `${label}: CSP allows unsafe-eval`);
  assert.ok(!csp.includes("*"), `${label}: CSP contains wildcard source`);
  assert.ok(!/\son[a-z]+\s*=/i.test(html), `${label}: inline event handler found`);
  assert.ok(!/\sstyle\s*=/i.test(html), `${label}: inline style attribute found`);
  assert.ok(!/javascript:/i.test(html), `${label}: javascript: URI found`);
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length > 0, `${label}: no module script tag found`);
  for (const script of scripts) {
    assert.equal((script[1] ?? "").trim(), "", `${label}: inline script body found`);
    assert.match(script[0], /\bsrc="\.\//, `${label}: script must load from self`);
  }
}

/* ---------- Main window document contracts ---------- */

test("main renderer: every byId hook exists in index.html or is created at runtime", () => {
  const staticIds = new Set(htmlIds(mainHtml));
  const runtimeIds = new Set(runtimeIdLiterals(rendererTs));
  const referenced = [
    ...byIdLiterals(combinedRendererTs),
    ...getElementByIdLiterals(combinedRendererTs),
    ...querySelectorIdLiterals(combinedRendererTs),
  ];
  const missing = [...new Set(referenced)].filter(
    (id) => !staticIds.has(id) && !runtimeIds.has(id),
  );
  assert.deepEqual(missing, []);
});

test("main renderer: required smoke and UI hook IDs are present", () => {
  const staticIds = new Set(htmlIds(mainHtml));
  const runtimeIds = new Set(runtimeIdLiterals(rendererTs));
  const requiredStatic = [
    // Core shell + smoke hooks
    "settings-drawer",
    "settings-panel",
    "settings-button",
    "settings-tabs",
    "settings-close",
    "settings-backdrop",
    "settings-search",
    "settings-search-clear",
    "settings-level-switch",
    "save-status",
    "key-storage-note",
    "config-path",
    "run-button",
    "task-input",
    "palette-button",
    "command-palette",
    "palette-list",
    "palette-command",
    "palette-close",
    "palette-run",
    "palette-settings",
    "palette-layer",
    "palette-scrim",
    "onboarding-overlay",
    "onboarding-card",
    // Session + memory + voice UI hooks
    "session-panel",
    "session-meta",
    "voice-reply-toggle",
    "new-session-button",
    "memory-button",
    "memory-strip",
    "details-toggle",
    "activity-panel",
    "session-timeline",
    "session-entries",
    "session-empty",
    "session-status",
    "clear-log-button",
    "voice-live",
    "voice-phase",
    "voice-mode-tag",
    "voice-partial",
    "voice-whisper",
    "voice-whisper-bar",
    "composer-error",
    "run-blockers",
    "kill-banner",
    "approval-panel",
    "confirm-modal",
    "confirm-title",
    "confirm-text",
    "confirm-ok",
    "confirm-cancel",
    // Authority center UI hooks
    "authority-button",
    "authority-backdrop",
    "authority-dialog",
    "authority-close",
    "authority-close-btn",
    "authority-summary",
    "authority-notice",
    "authority-body",
    "authority-settings",
    "authority-calibration",
    // Pointer & full 14-domain calibration UI hooks
    "calibration-button",
    "calibration-backdrop",
    "calibration-dialog",
    "calibration-close",
    "calibration-close-btn",
    "calibration-mode",
    "calibration-reroll",
    "calibration-progress-fill",
    "calibration-info",
    "calibration-board",
    "cal-target",
    "cal-stage-uia",
    "cal-stage-ai",
    "cal-ai-banner",
    "cal-ai-arena",
    "calibration-result",
    "calibration-reset",
    "calibration-start",
    // Titlebar / window controls
    "app",
    "panel-button",
    "pin-button",
    "minimize-button",
    "close-button",
    "helper-pill",
    "mode-pill",
    "status-button",
    "status-sheet",
    "status-close",
    "status-backdrop",
    "status-summary",
  ];
  const missingStatic = requiredStatic.filter((id) => !staticIds.has(id));
  assert.deepEqual(missingStatic, []);

  // Hooks created at runtime by onboarding / settings / voice views.
  const requiredRuntime = [
    "onboarding-api-key-input",
    "onboarding-next",
    "onboarding-skip",
    "config-export",
    "config-import",
    "voice-gemini-key-input",
    "voice-gemini-key-save",
    "voice-gemini-key-clear",
    "uninstall-app-button",
    "privacy-wipe-data-button",
  ];
  const missingRuntime = requiredRuntime.filter((id) => !runtimeIds.has(id));
  assert.deepEqual(missingRuntime, []);

  // Markup hooks the smoke runner depends on.
  assert.match(mainHtml, /\bclass="drawer-body"/);
  assert.match(mainHtml, /data-config-level="basic"/);
  assert.match(mainHtml, /data-config-level="advanced"/);
  assert.match(mainHtml, /data-config-level="expert"/);
});

test("authority center: every action kind is labelled, grouped and editable", () => {
  const labelBlock = rendererTs.match(
    /const AUTHORITY_KIND_LABELS: Record<ActionKind, string>\s*=\s*\{([\s\S]*?)\n\};/,
  );
  assert.ok(labelBlock, "AUTHORITY_KIND_LABELS literal not found");
  const labels = [...(labelBlock[1] ?? "").matchAll(/^\s{2}([a-z_]+):/gm)].map(
    (match) => match[1] ?? "",
  );
  assert.deepEqual([...labels].sort(), [...ACTION_KINDS].sort());

  const groupsBlock = rendererTs.match(
    /const AUTHORITY_RULE_GROUPS: Array<\{ title: string; kinds: ActionKind\[\] \}>\s*=\s*\[([\s\S]*?)\n\];/,
  );
  assert.ok(groupsBlock, "AUTHORITY_RULE_GROUPS literal not found");
  const grouped = new Set(
    [...(groupsBlock[1] ?? "").matchAll(/"([a-z_]+)"/g)]
      .map((match) => match[1] ?? "")
      .filter((kind) => (ACTION_KINDS as readonly string[]).includes(kind)),
  );
  const ungrouped = ACTION_KINDS.filter((kind) => !grouped.has(kind));
  assert.deepEqual(ungrouped, [], "action kinds missing from the authority rule groups");

  assert.match(rendererTs, /AUTHORITY_DECISION_LABELS[\s\S]*?allow:\s*"İzin ver"[\s\S]*?ask:\s*"Onay iste"[\s\S]*?deny:\s*"Engelle"/);
  assert.match(rendererTs, /buildPatch\(`safety\.rules\.\$\{kind\}`, decision\)/);
  assert.match(rendererTs, /dataset\.authorityKey/);
});

test("main renderer: static IDs are unique and aria-controls targets exist", () => {
  assertUniqueIds(mainHtml, "index.html");
  const staticIds = new Set(htmlIds(mainHtml));
  const runtimeIds = new Set(runtimeIdLiterals(rendererTs));
  const missingControls: string[] = [];
  for (const match of mainHtml.matchAll(/\baria-controls="([^"]+)"/g)) {
    const target = match[1] ?? "";
    if (!staticIds.has(target) && !runtimeIds.has(target)) missingControls.push(target);
  }
  assert.deepEqual(missingControls, []);
});

test("settings tabs contract matches TAB_MIN_LEVEL and renders data-settings-tab buttons", () => {
  const blockMatch = rendererTs.match(/const SETTINGS_TABS: SettingsTab\[\]\s*=\s*\[([\s\S]*?)\n\];/);
  assert.ok(blockMatch, "SETTINGS_TABS literal not found");
  const tabIds = [...(blockMatch[1] ?? "").matchAll(/\{\s*id:\s*"([^"]+)"/g)].map(
    (match) => match[1] ?? "",
  );
  assert.ok(tabIds.length >= 10, `expected at least 10 settings tabs, got ${tabIds.length}`);
  assert.equal(new Set(tabIds).size, tabIds.length, "SETTINGS_TABS contains duplicate ids");
  assert.deepEqual([...tabIds].sort(), Object.keys(TAB_MIN_LEVEL).sort());
  for (const level of Object.values(TAB_MIN_LEVEL)) {
    assert.ok(
      level === "basic" || level === "advanced" || level === "expert",
      `unexpected level ${level}`,
    );
  }
  assert.match(rendererTs, /dataset\.settingsTab\s*=\s*tab\.id/);
  assert.match(rendererTs, /aria-selected/);
});

test("main renderer: CSP, inline-script and inline-style lockdown", () => {
  assertLockedCsp(mainHtml, "index.html");
});

test("old 15-dot calibration is removed and full 14-domain calibration suite is wired", () => {
  assert.ok(!mainHtml.includes("calibration-dot"), "old calibration-dot must be removed from index.html");
  assert.ok(!mainCss.includes(".calibration-dot"), "old .calibration-dot CSS must be removed");
  assert.ok(!rendererTs.includes("CALIBRATION_TARGET_HITS"), "old 10-of-15 hit gate must be removed");
  assert.ok(!rendererTs.includes("CALIBRATION_MAX_CLICKS"), "old 15-click cap must be removed");
  for (const stageId of [
    "cal-stage-idle",
    "cal-stage-spatial",
    "cal-stage-clicks",
    "cal-stage-drag",
    "cal-stage-keyboard",
    "cal-stage-web",
    "cal-stage-ide",
    "cal-stage-uia",
    "cal-stage-vision",
    "cal-stage-os",
  ]) {
    assert.ok(mainHtml.includes(`id="${stageId}"`), `missing stage #${stageId}`);
  }
  assert.match(calibrationUiTs, /generateStratifiedCalibrationTargets\(/);
  assert.match(calibrationUiTs, /calibrationProbe\(/);
  assert.match(calibrationUiTs, /__skyfallRunCalibrationSuite/);
  assert.match(mainHtml, /value="ai_vision"/);
  assert.match(calibrationUiTs, /ai_vision_task/);
  assert.match(readFileSync(join(ROOT, "src", "desktop", "host.ts"), "utf8"), /case "ai_vision_task"/);
});

test("multilingual i18n and confirmed uninstall are wired across preload, main and renderers", () => {
  const preloadSrc = readFileSync(join(ROOT, "src", "desktop", "preload.cts"), "utf8");
  const mainSrc = readFileSync(join(ROOT, "src", "desktop", "main.ts"), "utf8");
  assert.match(preloadSrc, /uninstallApp/);
  assert.match(preloadSrc, /skyfall:uninstall-app/);
  assert.match(mainSrc, /skyfall:uninstall-app/);
  assert.match(rendererTs, /SUPPORTED_LANGUAGES/);
  assert.match(rendererTs, /applyDomTranslations/);
  assert.match(rendererTs, /promptUninstall/);
  assert.match(rendererTs, /uninstallApp\(\{\s*confirmed:\s*true\s*\}\)/);
  assert.match(panelTs, /applyDomTranslations/);
  assert.match(mainHtml, /data-i18n=/);
  assert.match(panelHtml, /data-i18n=/);
  assert.match(preloadSrc, /wipeLocalData/);
  assert.match(mainSrc, /skyfall:wipe-local-data/);
  assert.match(mainSrc, /web-contents-created/);
  assert.match(rendererTs, /promptWipeLocalData/);
  assert.match(mainHtml, /<html lang="en"/);
  assert.match(panelHtml, /<html lang="en"/);
});

/* ---------- Main window stylesheet contracts ---------- */

test("main stylesheet: covers every static and dynamically emitted renderer class", () => {
  const missingStatic = [...definedCssClasses(mainHtml)]
    .filter((className) => !hasClassSelector(mainCss, className))
    .sort();
  assert.deepEqual(missingStatic, [], "static index.html classes missing from styles.css");

  const dynamicClasses = emittedRendererClasses(combinedRendererTs);
  const missingDynamic = [...dynamicClasses]
    .filter((className) => !hasClassSelector(mainCss, className))
    .sort();
  assert.deepEqual(missingDynamic, [], "dynamic renderer classes missing from styles.css");
});

test("main stylesheet: themes, hidden rule, accessibility and motion safeguards", () => {
  assert.ok(hasHiddenRule(mainCss), "styles.css must define [hidden] { display: none !important }");
  assert.match(mainCss, /:root\[data-theme="dark"\]/);
  assert.match(mainCss, /:root\[data-theme="light"\]/);
  assert.match(mainCss, /:focus-visible/);
  assert.match(mainCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(mainCss, /-webkit-app-region:\s*drag/);
  assert.match(mainCss, /-webkit-app-region:\s*no-drag/);
});

/* ---------- Floating panel document + stylesheet contracts ---------- */

test("floating panel: byId hooks, smoke IDs and unique IDs", () => {
  assertUniqueIds(panelHtml, "panel.html");
  const ids = new Set(htmlIds(panelHtml));
  const missingById = [...new Set(byIdLiterals(panelTs))].filter((id) => !ids.has(id));
  assert.deepEqual(missingById, []);
  for (const id of [
    "panel-root",
    "panel-task-input",
    "panel-run-button",
    "panel-mic-button",
    "panel-open-main",
    "panel-more",
    "panel-sheet",
    "panel-menu-provider",
    "panel-menu-voice",
    "panel-menu-voice-value",
    "panel-menu-authority",
    "panel-reply-mode",
    "panel-reply-mode-value",
    "panel-menu-hotkey",
    "panel-settings",
    "panel-hide",
    "panel-provider",
    "panel-status-text",
    "panel-status-line",
    "panel-status-pill",
    "panel-memory",
    "panel-new-session",
    "panel-voice",
    "panel-voice-stop",
    "panel-reply",
    "panel-error",
    "panel-blocker",
    "panel-approval",
    "panel-kill",
  ]) {
    assert.ok(ids.has(id), `panel.html missing #${id}`);
  }
});

test("floating panel: CSP lockdown", () => {
  assertLockedCsp(panelHtml, "panel.html");
});

test("floating panel: stylesheet covers every class and live-voice state", () => {
  const missing = [...definedCssClasses(panelHtml)]
    .filter((className) => !hasClassSelector(panelCss, className))
    .sort();
  assert.deepEqual(missing, [], "panel.html classes missing from panel.css");
  for (const className of ["is-busy", "panel-banner-warn", "panel-banner-danger"]) {
    assert.ok(hasClassSelector(panelCss, className), `panel.css missing .${className}`);
  }
  assert.ok(hasHiddenRule(panelCss), "panel.css must define [hidden] { display: none !important }");
  assert.match(panelCss, /:root\[data-theme="light"\]/);
  assert.match(panelCss, /:root\[data-theme="dark"\]/);
  assert.match(panelCss, /--voice-level/);
  assert.match(panelCss, /\[data-voice-phase/);
  assert.match(panelCss, /\[data-tone/);
});

test("floating panel: reply rail sits at the bottom and grows downward with the message", () => {
  const contentStart = panelHtml.indexOf('<div id="panel-content"');
  const replyIndex = panelHtml.indexOf('id="panel-reply"');
  const killIndex = panelHtml.indexOf('id="panel-kill"');
  assert.ok(contentStart >= 0 && replyIndex > contentStart && killIndex > contentStart);
  assert.ok(replyIndex > killIndex, "panel-reply must be the last rail at the bottom of panel-content");
  const replyTextRule = panelCss.match(/\.panel-reply-text\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.ok(replyTextRule.includes("white-space: pre-wrap"));
  assert.doesNotMatch(replyTextRule, /max-height\s*:/, "reply text must not be height-capped");
  assert.doesNotMatch(replyTextRule, /overflow-y\s*:\s*auto/, "reply text must not scroll internally");
  assert.match(panelTs, /event\.message/, "finished task replies must feed the reply rail");
  assert.match(panelTs, /inner\.type === "say"/, "assistant say events must feed the reply rail");
  assert.match(panelTs, /inner\.type === "done"/, "done messages must feed the reply rail");
});

test("floating panel: collapsed orb launcher, activity ticker and quick settings", () => {
  // Starts as an icon-only launcher; the composer and telemetry stay hidden
  // until the orb is clicked.
  assert.match(panelHtml, /id="panel-shell"[^>]*data-open="false"/);
  assert.match(panelHtml, /id="panel-form"[^>]*hidden/);
  assert.match(panelHtml, /id="panel-telemetry"[^>]*hidden/);
  const ids = new Set(htmlIds(panelHtml));
  for (const id of ["panel-launcher", "panel-quick", "panel-activity", "panel-activity-text"]) {
    assert.ok(ids.has(id), `panel.html missing #${id}`);
  }
  // Agent activity ticker stays outside the hidden form/telemetry so it is
  // visible while collapsed, and is a single-line ellipsis ticker.
  const formStart = panelHtml.indexOf('id="panel-form"');
  const formEnd = panelHtml.indexOf("</form>", formStart);
  const activityIndex = panelHtml.indexOf('id="panel-activity"');
  assert.ok(activityIndex > formEnd, "activity ticker must live outside the composer form");
  const tickerRule = panelCss.match(/\.panel-activity-text\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(tickerRule, /text-overflow:\s*ellipsis/);
  assert.match(tickerRule, /white-space:\s*nowrap/);
  assert.match(panelCss, /\.panel-shell\[data-open="false"\]\s+\.panel-activity/);
  // Automation hooks: the launcher opens the composer, the quick button opens
  // the main window on General settings, and the activity feed only prints
  // normalized action kinds + coordinates (never raw action payloads).
  assert.match(panelTs, /launcher\.addEventListener\("click",\s*\(\)\s*=>\s*setPanelOpen\(true,\s*true\)\)/);
  assert.match(panelTs, /quickButton\.addEventListener\("click",\s*\(\)\s*=>\s*openMain\("general"\)\)/);
  assert.match(panelTs, /inner\.type === "thought"/);
  assert.match(panelTs, /describeActivityAction/);
  const tickerWrites = [...panelTs.matchAll(/activityText\.textContent\s*=\s*([^;]+);/g)].map(
    (match) => (match[1] ?? "").trim(),
  );
  assert.deepEqual(tickerWrites, ["activityLine"], "activity ticker must only show the sanitized activity line");
  // Expanded and collapsed states both animate.
  assert.match(panelCss, /@keyframes\s+panel-unfurl/);
  assert.match(panelCss, /@keyframes\s+panel-orb-collapse/);
  assert.match(panelCss, /\.panel-shell\.is-opening\s+\.panel-form/);
  // The session emits a safe thought marker (turn only, no raw chain-of-thought).
  const sessionTs = readFileSync(join(ROOT, "src", "core", "session.ts"), "utf8");
  assert.match(sessionTs, /\|\s*\{\s*type:\s*"thought";\s*turn:\s*number\s*\}/);
  assert.match(sessionTs, /this\.emit\(\{\s*type:\s*"thought",\s*turn\s*\}\)/);
});

test("mode switching and universal thinking level hooks exist across main window and panel", () => {
  const mainIds = new Set([...htmlIds(mainHtml), ...runtimeIdLiterals(rendererTs)]);
  for (const id of [
    "composer-reasoning-select",
    "provider-reasoning-effort",
    "provider-add-reasoning-effort",
    "agent-mode-select",
  ]) {
    assert.ok(mainIds.has(id), `main renderer missing #${id}`);
  }
  const panelIds = new Set(htmlIds(panelHtml));
  for (const id of [
    "panel-mode",
    "panel-mode-picker",
    "panel-mode-confirm",
    "panel-mode-confirm-ok",
    "panel-mode-confirm-cancel",
  ]) {
    assert.ok(panelIds.has(id), `panel.html missing #${id}`);
  }
  assert.match(panelHtml, /<button[^>]*id="panel-mode"/, "panel-mode must be a clickable button");
});

/* ---------- Desktop ring-cursor overlay contracts ---------- */

test("desktop cursor overlay: CSP lockdown, unique IDs, stylesheet coverage and minimal bridge", () => {
  assertLockedCsp(overlayHtml, "overlay.html");
  assertUniqueIds(overlayHtml, "overlay.html");
  const ids = new Set(htmlIds(overlayHtml));
  assert.ok(ids.has("desktop-cursor"), "overlay.html missing #desktop-cursor");
  const missingById = [...new Set(getElementByIdLiterals(overlayTs))].filter((id) => !ids.has(id));
  assert.deepEqual(missingById, [], "overlay.ts getElementById targets missing from overlay.html");

  const missingClasses = [...definedCssClasses(overlayHtml)]
    .filter((className) => !hasClassSelector(overlayCss, className))
    .sort();
  assert.deepEqual(missingClasses, [], "overlay.html classes missing from overlay.css");
  assert.ok(hasClassSelector(overlayCss, "is-down"), "overlay.css missing .is-down press state");
  assert.match(overlayCss, /:root\[data-cursor-visible="true"\]/);
  assert.match(overlayCss, /--cursor-ring:\s*#ffffff/);
  assert.match(overlayCss, /--cursor-press:\s*#2f8cff/);
  assert.match(overlayCss, /--cursor-press-soft:\s*rgba\(47,\s*140,\s*255,\s*0\.22\)/);
  assert.match(overlayCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(overlayCss, /background:\s*transparent/);
  assert.match(overlayCss, /cursor:\s*none/);

  // Geometry must travel through CSSOM custom properties so the strict
  // style-src 'self' CSP holds; no inline styles or eval in the overlay.
  assert.match(overlayTs, /style\.setProperty\(\s*"--cursor-x"/);
  assert.match(overlayTs, /style\.setProperty\(\s*"--cursor-y"/);
  assert.doesNotMatch(overlayTs, /\.style\.(?:left|top|transform|cssText)\s*=/);
  assert.doesNotMatch(overlayTs, /\beval\s*\(|new Function\s*\(/);
  assert.doesNotMatch(overlayHtml, /<script(?![^>]*\bsrc=)[^>]*>/i);

  // The overlay preload exposes the cursor feed only — no host APIs.
  const overlayPreloadCode = overlayPreloadTs
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  assert.match(overlayPreloadCode, /skyfall:cursor-feed/);
  assert.match(overlayPreloadCode, /contextBridge\.exposeInMainWorld\(\s*"skyfallOverlay"/);
  assert.doesNotMatch(
    overlayPreloadCode,
    /\binvoke\b|skyfall:state|setApiKey|updateConfig|ipcRenderer\.send/,
  );

  // build:copy ships the overlay document and stylesheet.
  const copyAssets = readFileSync(join(ROOT, "scripts", "copy-assets.mjs"), "utf8");
  for (const asset of ["overlay.html", "overlay.css"]) {
    assert.ok(copyAssets.includes(asset), `copy-assets.mjs must ship ${asset}`);
  }
});
