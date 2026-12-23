import { NativeHelperClient } from "./helper-client.ts";

interface BenchOptions {
  frames: number;
  intervalMs: number;
  scale: number;
}

function parseArgs(): BenchOptions {
  const scaleArg = process.argv[2];
  const framesArg = process.argv[3];
  return {
    frames: framesArg ? Number(framesArg) : 90,
    intervalMs: 1000 / 60,
    scale: scaleArg ? Number(scaleArg) : 0.5,
  };
}

const options = parseArgs();
const client = new NativeHelperClient({ dryRun: true, noHook: true });
try {
  await client.start();
  const bench = await client.benchCapture({ ...options, intervalMs: options.intervalMs });
  const shot = await client.capture({ scale: 0.25 });
  console.log(
    JSON.stringify(
      {
        helper: { dryRun: true, hook: false },
        bench,
        captureCheck: {
          width: shot.width,
          height: shot.height,
          bytes: shot.data.length,
          format: shot.format,
        },
      },
      null,
      2,
    ),
  );
} finally {
  client.stop();
}
