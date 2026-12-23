import { runEvals } from "./harness.ts";

const report = await runEvals();
console.log(JSON.stringify(report, null, 2));
if (!report.passed) process.exitCode = 1;
