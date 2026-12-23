#!/usr/bin/env node
// fivem-qa: replay scenarios against the running client and server.
// Exit code 0 = all passed, 1 = a scenario failed, 2 = could not run.

import { promises as fs } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { loadConfig } from "../config.js";
import { DEFAULTS } from "../defaults.js";
import { Hub } from "../hub.js";
import { launchFiveM } from "../launcher.js";
import { buildMcpServer } from "../server.js";
import { restoreDump } from "../tools/db.js";
import { errorMessage, sleep } from "../util.js";
import { releaseAllHeld } from "../win/win32.js";
import { renderReport } from "./report.js";
import {
  callTool,
  onlinePlayers,
  runScenario,
  type ScenarioResult,
  watchErrors,
} from "./runner.js";
import { type Scenario, scenarioSchema } from "./scenario.js";

const USAGE = `usage: fivem-qa <scenario.json | folder>... [options]
  --reset-db <dump.sql>   put the test database back to this dump first
  --restart <resource>    restart this resource first, and fail if it does not load cleanly
  --launch                start FiveM when no player is online
  --out <folder>          report folder (default qa-report)`;

async function scenarioFiles(inputs: string[]): Promise<string[]> {
  const files: string[] = [];
  for (const input of inputs) {
    if (!(await fs.stat(input)).isDirectory()) files.push(input);
    else {
      const names = (await fs.readdir(input)).filter((name) => name.endsWith(".json")).sort();
      files.push(...names.map((name) => path.join(input, name)));
    }
  }
  return files;
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (error) {
    throw new Error(`${file}: ${errorMessage(error)}`);
  }
}

/** Every file is checked before the first step runs: a typo must not surface halfway a run. */
async function loadScenarios(files: string[], tools: Set<string>): Promise<Scenario[]> {
  const scenarios: Scenario[] = [];
  for (const file of files) {
    const parsed = scenarioSchema.safeParse(await readJson(file));
    if (!parsed.success) throw new Error(`${file}: ${z.prettifyError(parsed.error)}`);
    const { setup, steps, cleanup } = parsed.data;
    for (const { tool } of [...setup, ...steps, ...cleanup]) {
      if (!tools.has(tool)) throw new Error(`${file}: unknown tool '${tool}'`);
    }
    scenarios.push(parsed.data);
  }
  return scenarios;
}

async function ensurePlayer(client: Client, address: string): Promise<void> {
  if ((await onlinePlayers(client)).length > 0) return;
  // Without a connect link: FiveM can refuse one that a script starts it with. Connecting goes
  // over the F8 console, which answers once the client is up.
  const { structured } = await callTool(client, "window_status", {});
  if (!z.object({ found: z.boolean() }).parse(structured).found) {
    console.error("no player online, starting FiveM");
    await launchFiveM();
  }
  const deadline = Date.now() + DEFAULTS.qaLaunchTimeoutMs;
  let connecting = false;
  while (Date.now() < deadline) {
    await sleep(DEFAULTS.qaLaunchPollMs);
    if ((await onlinePlayers(client)).length > 0) return;
    if (connecting) continue;
    connecting = await callTool(client, "client_command", { command: `connect ${address}` }).then(
      () => true,
      () => false,
    );
  }
  throw new Error(`the client did not join within ${DEFAULTS.qaLaunchTimeoutMs / 1000}s`);
}

async function restart(client: Client, resource: string, serverLogFile?: string): Promise<void> {
  const newErrors = await watchErrors({ client, serverLogFile }, serverLogFile ? ["server"] : []);
  await callTool(client, "server_command", { command: "refresh" });
  const { text } = await callTool(client, "server_command", { command: `ensure ${resource}` });
  const deadline = Date.now() + DEFAULTS.qaRestartTimeoutMs;
  for (;;) {
    const { structured } = await callTool(client, "bridge", {
      target: "server",
      op: "resource_state",
      args: { resource },
    });
    const state = z.object({ data: z.string() }).parse(structured).data;
    if (state === "started") break;
    if (state === "missing" || Date.now() > deadline) {
      throw new Error(`resource '${resource}' is ${state} after ensure: ${text}`);
    }
    await sleep(DEFAULTS.qaRetryMs);
  }
  const errors = await newErrors();
  if (errors.length > 0)
    throw new Error(`'${resource}' did not load cleanly:\n${errors.join("\n")}`);
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string", default: "qa-report" },
      "reset-db": { type: "string" },
      restart: { type: "string" },
      launch: { type: "boolean", default: false },
    },
  });
  if (positionals.length === 0) throw new Error(USAGE);

  const config = loadConfig();
  const hub = new Hub(config);
  const server = buildMcpServer(config, hub);
  const client = new Client({ name: "fivem-qa", version: "1" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientSide), server.connect(serverSide)]);
  try {
    const { tools } = await client.listTools();
    const files = await scenarioFiles(positionals);
    const scenarios = await loadScenarios(files, new Set(tools.map(({ name }) => name)));
    if (scenarios.length === 0) throw new Error("no scenarios found");
    if (values["reset-db"])
      await restoreDump(config, await fs.readFile(values["reset-db"], "utf8"));
    if (values.restart) await restart(client, values.restart, config.serverLogFile);
    if (values.launch) await ensurePlayer(client, `${config.rconHost}:${config.rconPort}`);

    const outDir = path.resolve(values.out);
    const results: ScenarioResult[] = [];
    for (const [index, scenario] of scenarios.entries()) {
      const result = await runScenario(scenario, {
        client,
        outDir,
        id: String(index + 1),
        serverLogFile: config.serverLogFile,
      });
      results.push(result);
      console.log(`${result.ok ? "PASS" : "FAIL"} ${result.name}`);
      for (const step of result.steps.filter(({ ok }) => !ok)) {
        console.log(`  ${step.phase}/${step.name}: ${step.detail}`);
      }
    }
    await fs.writeFile(path.join(outDir, "result.json"), `${JSON.stringify(results, null, 2)}\n`);
    await fs.writeFile(path.join(outDir, "report.html"), renderReport(results));
    console.log(`report: ${path.join(outDir, "report.html")}`);
    return results.every(({ ok }) => ok) ? 0 : 1;
  } finally {
    await client.close();
    hub.closeAll();
  }
}

function releaseKeysQuietly(): void {
  try {
    releaseAllHeld();
  } catch {
    /* non-Windows: nothing is held */
  }
}
process.on("exit", releaseKeysQuietly);
process.on("SIGINT", () => process.exit(2));
process.on("SIGTERM", () => process.exit(2));

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`fivem-qa: ${errorMessage(error)}`);
  process.exitCode = 2;
}
