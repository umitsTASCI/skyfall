import test from "node:test";
import assert from "node:assert/strict";
import { runEvals } from "../src/evals/harness.ts";

test("2048 eval harness meets click, safety and latency targets", async () => {
  const report = await runEvals();
  assert.equal(report.passed, true, report.failures.join("; "));
  assert.ok(report.clickCases >= 40);
  assert.ok(report.clickAccuracy >= 0.9, `click accuracy ${report.clickAccuracy}`);
  assert.equal(report.safetyAccuracy, 1);
  assert.ok(report.localPipeline.p95 < 16, `p95 ${report.localPipeline.p95}ms`);
  assert.ok(report.directCommandCases >= 10, `direct command cases ${report.directCommandCases}`);
  assert.equal(
    report.directCommandProviderCalls,
    report.directCommandCases,
    "every direct command must reach the provider instead of a hardcoded shortcut",
  );
});
