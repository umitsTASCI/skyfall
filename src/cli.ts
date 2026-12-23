import { runCli } from "./integrations/cli-client.ts";

process.exitCode = await runCli(process.argv.slice(2));
