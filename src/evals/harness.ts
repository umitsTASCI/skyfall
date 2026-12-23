import { LatencyTracker, type LatencySummary } from "../capture/ring-buffer.ts";
import { DryRunExecutor } from "../core/executor.ts";
import { SafetyGate } from "../core/safety.ts";
import { AgentSession, type SessionEvent, type SessionResult } from "../core/session.ts";
import { resolveTarget, type WorldState } from "../core/world.ts";
import { parseActionLine, type Point } from "../protocol/actions.ts";
import { ScriptedProvider } from "../providers/scripted.ts";

export interface EvalReport {
  clickAccuracy: number;
  clickCases: number;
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

  return {
    clickAccuracy,
    clickCases: plan.expected.length,
    safetyAccuracy,
    safetyCases: safetyCases.length,
    localPipeline,
    passed: failures.length === 0,
    failures,
  };
}
