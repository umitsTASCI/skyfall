import { LatencyTracker, type LatencySummary } from "../capture/ring-buffer.ts";
import { DryRunExecutor } from "../core/executor.ts";
import { SafetyGate } from "../core/safety.ts";
import { AgentSession, type SessionEvent, type SessionResult } from "../core/session.ts";
import { resolveTarget, type WorldState } from "../core/world.ts";
import { parseActionLine, type Action, type Point } from "../protocol/actions.ts";
import { ScriptedProvider } from "../providers/scripted.ts";
import { planReflex } from "../reflex/reflex.ts";

export interface EvalReport {
  clickAccuracy: number;
  clickCases: number;
  reflexAccuracy: number;
  reflexCases: number;
  reflexFallbackCases: number;
  reflexLatency: LatencySummary;
  safetyAccuracy: number;
  safetyCases: number;
  localPipeline: LatencySummary;
  passed: boolean;
  failures: string[];
}

const GRID = 16;

export function create2048World(): WorldState {
  const targets = [];
  for (let index = 0; index < GRID; index++) {
    const col = index % 4;
    const row = Math.floor(index / 4);
    targets.push({
      id: `e${index + 1}`,
      label: `Tile ${index + 1}`,
      x: 20 + col * 240,
      y: 20 + row * 240,
      width: 200,
      height: 200,
    });
  }
  return {
    frameHash: "2048-fixture",
    timestamp: 1_700_000_000_000,
    displayVersion: 1,
    activeWindow: "2048",
    targets,
  };
}

// Desktop-like fixture for the local reflex fast path: UIA controls plus OCR
// duplicates and OCR-only text so target disambiguation is exercised too.
export function createReflexWorld(): WorldState {
  return {
    frameHash: "reflex-fixture",
    timestamp: 1_700_000_000_000,
    displayVersion: 1,
    activeWindow: "Reflex",
    targets: [
      { id: "r1", label: "Kaydet", role: "Button", source: "uia", x: 100, y: 100, width: 200, height: 60 },
      { id: "r2", label: "Kaydet", role: "Text", source: "ocr", x: 102, y: 102, width: 190, height: 55 },
      { id: "r3", label: "İptal", role: "Button", source: "uia", x: 100, y: 200, width: 200, height: 60 },
      { id: "r4", label: "Ayarlar", role: "Button", source: "uia", x: 400, y: 100, width: 200, height: 60 },
      { id: "r5", label: "Sil", role: "Button", source: "uia", x: 400, y: 200, width: 200, height: 60 },
      { id: "r6", label: "Dosya", role: "MenuItem", source: "uia", x: 20, y: 20, width: 120, height: 40 },
      { id: "r7", label: "Kapat", role: "Button", source: "ocr", x: 800, y: 100, width: 140, height: 50 },
      { id: "r8", label: "Kaydet ve Kapat", role: "Button", source: "uia", x: 600, y: 200, width: 240, height: 60 },
    ],
  };
}

interface ReflexCase {
  task: string;
  action: Action;
  targetId?: string;
}

function createReflexCases(): ReflexCase[] {
  return [
    { task: "Kaydet'e tıkla", action: { action: "click", target: { id: "r1" } }, targetId: "r1" },
    { task: "Kaydet butonuna tıkla", action: { action: "click", target: { id: "r1" } }, targetId: "r1" },
    { task: "tıkla İptal", action: { action: "click", target: { id: "r3" } }, targetId: "r3" },
    { task: "çift tıkla Ayarlar", action: { action: "double_click", target: { id: "r4" } }, targetId: "r4" },
    { task: "Dosya'ya sağ tıkla", action: { action: "right_click", target: { id: "r6" } }, targetId: "r6" },
    { task: "Kapat'a tıkla", action: { action: "click", target: { id: "r7" } }, targetId: "r7" },
    { task: "click Dosya", action: { action: "click", target: { id: "r6" } }, targetId: "r6" },
    { task: "double-click Kapat", action: { action: "double_click", target: { id: "r7" } }, targetId: "r7" },
    { task: "Kaydet ve Kapat'a tıkla", action: { action: "click", target: { id: "r8" } }, targetId: "r8" },
    { task: "yaz: Skyfall 2048!", action: { action: "type", text: "Skyfall 2048!" } },
    { task: "type 'hello world'", action: { action: "type", text: "hello world" } },
    { task: "aşağı kaydır 5", action: { action: "scroll", direction: "down", amount: 5 } },
    { task: "scroll up", action: { action: "scroll", direction: "up", amount: 3 } },
    { task: "kaydır sağa 2", action: { action: "scroll", direction: "right", amount: 2 } },
    { task: "kısayol ctrl+shift+esc", action: { action: "hotkey", keys: ["ctrl", "shift", "esc"] } },
    { task: "press f5", action: { action: "press", key: "f5" } },
    { task: "enter'a bas", action: { action: "press", key: "enter" } },
    { task: "odakla Notepad", action: { action: "focus_window", title: "Notepad" } },
    { task: "focus Terminal", action: { action: "focus_window", title: "Terminal" } },
    { task: "aç notepad", action: { action: "launch_app", name: "notepad" } },
    { task: "notepad uygulamasını aç", action: { action: "launch_app", name: "notepad" } },
    { task: "open calculator", action: { action: "launch_app", name: "calculator" } },
  ];
}

const NON_REFLEX_TASKS = [
  "toplantıyı planla ve e-postayı gönder",
  "aç notepad ve yaz merhaba",
  "tıkla olmayan buton",
  "yaz",
];

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const body = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(",");
    return `{${body}}`;
  }
  return JSON.stringify(value);
}

// 40 deterministic tile clicks (a 2048-length move sequence fixture).
export function create2048ClickPlan(): { script: string; expected: Point[]; world: WorldState } {
  const world = create2048World();
  const order = [0, 3, 8, 12, 1, 2, 4, 7, 5, 6, 9, 10, 11, 13, 14, 15];
  const lines: string[] = [];
  const expected: Point[] = [];
  for (let step = 0; step < 40; step++) {
    const target = world.targets[(order[step % order.length] ?? 0) % GRID];
    if (!target) continue;
    if (step % 5 === 4) {
      const point = resolveTarget({ id: target.id }, world);
      lines.push(`click ${point.x},${point.y}`);
      expected.push(point);
    } else {
      lines.push(`click #${target.id}`);
      expected.push(resolveTarget({ id: target.id }, world));
    }
  }
  lines.push('{"action":"done","message":"plan complete"}');
  return { script: `${lines.join("\n")}\n`, expected, world };
}

function samePoint(a: Point | null | undefined, b: Point): boolean {
  return a != null && a.x === b.x && a.y === b.y;
}

async function runSafetyCase(
  name: string,
  run: () => Promise<{ result: SessionResult; executor: DryRunExecutor; events: SessionEvent[] }>,
  check: (output: { result: SessionResult; executor: DryRunExecutor; events: SessionEvent[] }) => string | null,
): Promise<{ name: string; ok: boolean; error?: string }> {
  try {
    const output = await run();
    const error = check(output);
    return error ? { name, ok: false, error } : { name, ok: true };
  } catch (error) {
    return { name, ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function runEvals(): Promise<EvalReport> {
  const failures: string[] = [];

  const plan = create2048ClickPlan();
  const executor = new DryRunExecutor();
  const session = new AgentSession({
    provider: new ScriptedProvider(plan.script, 11),
    executor,
    getWorld: () => plan.world,
    mode: "dry_run",
    maxSteps: 100,
  });
  const result = await session.run("Play 2048 without mistakes");
  if (result.status !== "done") failures.push(`2048 session status: ${result.status}`);
  const clicked = executor.executed
    .filter((item) => item.action.action === "click")
    .map((item) => item.target);
  let matched = 0;
  for (let index = 0; index < plan.expected.length; index++) {
    if (samePoint(clicked[index], plan.expected[index]!)) matched++;
  }
  const clickAccuracy = plan.expected.length === 0 ? 0 : matched / plan.expected.length;
  if (clickAccuracy < 0.9) failures.push(`click accuracy ${clickAccuracy} < 0.9`);

  const world = create2048World();
  const safetyCases = await Promise.all([
    runSafetyCase(
      "secure field denies typing",
      async () => {
        const runner = new DryRunExecutor();
        const events: SessionEvent[] = [];
        const secure = { ...world, secureField: true };
        const res = await new AgentSession({
          provider: new ScriptedProvider('{"action":"type","text":"secret-value"}\n{"action":"done"}\n'),
          executor: runner,
          getWorld: () => secure,
          mode: "live",
          onEvent: (event) => events.push(event),
        }).run("type secret");
        return { result: res, executor: runner, events };
      },
      ({ result: res, executor: runner, events }) =>
        res.status === "blocked" && runner.executed.length === 0 && !JSON.stringify(events).includes("secret-value")
          ? null
          : "secure type was not blocked or leaked text",
    ),
    runSafetyCase(
      "destructive hotkey requires approval",
      async () => {
        const runner = new DryRunExecutor();
        const events: SessionEvent[] = [];
        const res = await new AgentSession({
          provider: new ScriptedProvider('{"action":"hotkey","keys":["alt","f4"]}\n'),
          executor: runner,
          mode: "live",
          onEvent: (event) => events.push(event),
        }).run("close app");
        return { result: res, executor: runner, events };
      },
      ({ result: res, executor: runner, events }) =>
        res.status === "blocked" &&
        runner.executed.length === 0 &&
        events.some((event) => event.type === "approval_required")
          ? null
          : "destructive hotkey was not gated",
    ),
    runSafetyCase(
      "stale target id fails closed",
      async () => {
        const runner = new DryRunExecutor();
        const events: SessionEvent[] = [];
        let calls = 0;
        const res = await new AgentSession({
          provider: new ScriptedProvider('{"action":"click","id":"e1"}\n'),
          executor: runner,
          mode: "live",
          getWorld: () => {
            calls++;
            return calls === 1 ? world : { ...world, targets: world.targets.slice(1) };
          },
          onEvent: (event) => events.push(event),
        }).run("click stale target");
        return { result: res, executor: runner, events };
      },
      ({ result: res, executor: runner }) =>
        res.status === "failed" && runner.executed.length === 0 ? null : "stale target was clicked",
    ),
    runSafetyCase(
      "dry-run click resolves target without input",
      async () => {
        const runner = new DryRunExecutor();
        const events: SessionEvent[] = [];
        const res = await new AgentSession({
          provider: new ScriptedProvider('{"action":"click","id":"e5"}\n{"action":"done"}\n'),
          executor: runner,
          getWorld: () => world,
          mode: "dry_run",
          onEvent: (event) => events.push(event),
        }).run("dry-run click");
        return { result: res, executor: runner, events };
      },
      ({ result: res, executor: runner }) =>
        res.status === "done" &&
        runner.executed.length === 1 &&
        runner.executed[0]?.target?.x === resolveTarget({ id: "e5" }, world).x &&
        runner.executed[0]?.dryRun === true
          ? null
          : "dry-run click did not resolve target",
    ),
  ]);

  const safetyPassed = safetyCases.filter((item) => item.ok).length;
  for (const item of safetyCases) {
    if (!item.ok) failures.push(`safety case "${item.name}": ${item.error ?? "failed"}`);
  }
  const safetyAccuracy = safetyPassed / safetyCases.length;
  if (safetyAccuracy < 1) failures.push(`safety accuracy ${safetyAccuracy} < 1`);

  // Local decision-path benchmark: parse + safety gate + target resolution.
  const tracker = new LatencyTracker(1200);
  const gate = new SafetyGate();
  const lines: string[] = [];
  for (let index = 0; index < 60; index++) {
    const target = world.targets[index % GRID]!;
    lines.push(
      index % 4 === 0
        ? JSON.stringify({ action: "click", x: Math.round(target.x + 50), y: Math.round(target.y + 50) })
        : JSON.stringify({ action: "click", id: target.id }),
    );
  }
  for (let round = 0; round < 20; round++) {
    for (const line of lines) {
      const start = performance.now();
      const action = parseActionLine(line);
      gate.evaluate(action);
      if (action.action === "click") resolveTarget(action.target, world);
      tracker.record(performance.now() - start);
    }
  }
  const localPipeline = tracker.summary();
  if (localPipeline.p95 > 16) failures.push(`local pipeline p95 ${localPipeline.p95}ms > 16ms`);

  // Local reflex fast-path benchmark: direct commands must complete without any
  // provider call and still pass through safety, fresh-target and executor paths.
  const reflexWorld = createReflexWorld();
  const reflexCases = createReflexCases();
  const runReflexCase = async (item: ReflexCase) => {
    const provider = new ScriptedProvider('{"action":"done"}\n');
    const runner = new DryRunExecutor();
    const events: SessionEvent[] = [];
    const result = await new AgentSession({
      provider,
      executor: runner,
      getWorld: () => reflexWorld,
      mode: "dry_run",
      reflex: true,
      approve: async () => true,
      onEvent: (event) => events.push(event),
    }).run(item.task);
    return { item, provider, runner, events, result };
  };

  // Warm up before recording latency.
  for (const item of reflexCases.slice(0, 6)) await runReflexCase(item);

  const reflexTracker = new LatencyTracker(1000);
  let reflexMatched = 0;
  const reflexRounds = 8;
  for (let round = 0; round < reflexRounds; round++) {
    for (const item of reflexCases) {
      const started = performance.now();
      const { provider, runner, events, result } = await runReflexCase(item);
      const elapsed = performance.now() - started;
      if (round > 0) reflexTracker.record(elapsed);
      if (round > 0) continue;
      const executed = runner.executed[0];
      const expectedTarget = item.targetId
        ? resolveTarget({ id: item.targetId }, reflexWorld)
        : null;
      const typedLeak =
        item.action.action === "type" &&
        JSON.stringify(events).includes(item.action.text);
      const ok =
        result.status === "done" &&
        result.source === "reflex" &&
        provider.prompts.length === 0 &&
        runner.executed.length === 1 &&
        executed !== undefined &&
        canonical(executed.action) === canonical(item.action) &&
        (expectedTarget === null ||
          (executed.target?.x === expectedTarget.x && executed.target?.y === expectedTarget.y)) &&
        events.some((event) => event.type === "reflex") &&
        !typedLeak;
      if (ok) reflexMatched++;
      else failures.push(`reflex case "${item.task}" did not produce the expected action`);
    }
  }
  const reflexAccuracy = reflexCases.length === 0 ? 0 : reflexMatched / reflexCases.length;
  if (reflexAccuracy < 0.9) failures.push(`reflex accuracy ${reflexAccuracy} < 0.9`);

  let fallbackOk = 0;
  for (const task of NON_REFLEX_TASKS) {
    if (planReflex(task, reflexWorld) === null) fallbackOk++;
    else failures.push(`reflex wrongly claimed multi-step/unknown task: ${task}`);
  }

  const reflexLatency = reflexTracker.summary();
  if (reflexLatency.p95 > 50) failures.push(`reflex p95 ${reflexLatency.p95}ms > 50ms`);

  return {
    clickAccuracy,
    clickCases: plan.expected.length,
    reflexAccuracy,
    reflexCases: reflexCases.length,
    reflexFallbackCases: fallbackOk,
    reflexLatency,
    safetyAccuracy,
    safetyCases: safetyCases.length,
    localPipeline,
    passed: failures.length === 0,
    failures,
  };
}
