import { promises as fs } from "node:fs";
import path from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { DEFAULTS } from "../defaults.js";
import { errorMessage, sleep } from "../util.js";
import { fillPlayer, mismatch, type Scenario, type Step, usesPlayer } from "./scenario.js";

export interface StepResult {
  phase: "setup" | "steps" | "cleanup" | "checks";
  name: string;
  ok: boolean;
  durationMs: number;
  /** What came back: the failure reason, or the tool's text. */
  detail: string;
  /** File name inside the report folder. */
  screenshot?: string;
}

export interface ScenarioResult {
  name: string;
  ok: boolean;
  startedAt: string;
  durationMs: number;
  steps: StepResult[];
}

export interface RunOptions {
  client: Client;
  outDir: string;
  /** Prefix for screenshot files, unique per scenario in a run. */
  id: string;
  serverLogFile?: string | undefined;
}

const SCRIPT_ERROR =
  "SCRIPT ERROR|Error loading script|Error parsing script|Failed to load script|" +
  "Could not load file or assembly|Unhandled exception|Uncaught";

const playersSchema = z.object({ data: z.array(z.object({ src: z.number() })) });
const consoleSchema = z.object({
  nextSeq: z.number(),
  clientError: z.string().optional(),
  lines: z.array(z.object({ channel: z.string(), message: z.string() })),
});

interface ToolOutcome {
  text: string;
  structured: unknown;
  image: Buffer | null;
}

export async function callTool(
  client: Client,
  tool: string,
  args: Record<string, unknown>,
): Promise<ToolOutcome> {
  const reply = CallToolResultSchema.parse(
    await client.callTool({ name: tool, arguments: args }, undefined, {
      timeout: DEFAULTS.qaToolTimeoutMs,
    }),
  );
  const text = reply.content
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n");
  if (reply.isError) throw new Error(text);
  const image = reply.content.find((part) => part.type === "image");
  return {
    text,
    structured: reply.structuredContent,
    image: image ? Buffer.from(image.data, "base64") : null,
  };
}

export async function onlinePlayers(client: Client): Promise<number[]> {
  const { structured } = await callTool(client, "bridge", { target: "server", op: "players" });
  return playersSchema.parse(structured).data.map(({ src }) => src);
}

/** Remembers where both consoles stood, so only errors from this run count. */
export async function watchErrors(
  { client, serverLogFile }: Pick<RunOptions, "client" | "serverLogFile">,
  targets: Scenario["failOnScriptErrors"],
) {
  const readClient = async (extra: Record<string, unknown>) => {
    const { structured } = await callTool(client, "read_console", { target: "client", ...extra });
    const view = consoleSchema.parse(structured);
    if (view.clientError) throw new Error(`client console unavailable: ${view.clientError}`);
    return view;
  };
  const afterSeq = targets.includes("client") ? (await readClient({ limit: 1 })).nextSeq : 0;
  let offset = 0;
  if (targets.includes("server")) {
    if (!serverLogFile) throw new Error("failOnScriptErrors 'server' needs FIVEM_SERVER_LOG");
    offset = (await fs.stat(serverLogFile)).size;
  }

  return async (): Promise<string[]> => {
    const errors: string[] = [];
    if (targets.includes("client")) {
      const { lines } = await readClient({ afterSeq, pattern: SCRIPT_ERROR });
      errors.push(...lines.map((line) => `client [${line.channel}] ${line.message}`));
    }
    if (targets.includes("server") && serverLogFile) {
      const log = await fs.readFile(serverLogFile);
      // PowerShell's Tee-Object writes UTF-16: no pattern would match and every run would look clean.
      if (log[0] === 0xff && log[1] === 0xfe) {
        throw new Error(`${serverLogFile} is UTF-16; write the server log as UTF-8`);
      }
      const fresh = log.subarray(log.length < offset ? 0 : offset).toString("utf8");
      const pattern = new RegExp(SCRIPT_ERROR);
      errors.push(
        ...fresh
          .split(/\r?\n/)
          .filter((line) => pattern.test(line))
          .map((line) => `server ${line}`),
      );
    }
    return errors;
  };
}

export async function runScenario(
  scenario: Scenario,
  options: RunOptions,
): Promise<ScenarioResult> {
  const { client, outDir, id } = options;
  const started = Date.now();
  const results: StepResult[] = [];
  let player: number | null = null;

  const testPlayer = async (): Promise<number> => {
    if (player !== null) return player;
    const [only, ...others] = await onlinePlayers(client);
    if (only === undefined || others.length > 0) {
      throw new Error(
        `$player needs exactly one player online, found ${only === undefined ? 0 : others.length + 1}`,
      );
    }
    player = only;
    return only;
  };

  const attempt = async (step: Step): Promise<ToolOutcome> => {
    const filled = usesPlayer(step.args)
      ? z.record(z.string(), z.unknown()).parse(fillPlayer(step.args, await testPlayer()))
      : step.args;
    const outcome = await callTool(client, step.tool, filled);
    if (step.expect !== undefined) {
      const difference = mismatch(step.expect, outcome.structured);
      if (difference) throw new Error(difference);
    }
    return outcome;
  };

  const record = async (
    phase: StepResult["phase"],
    name: string,
    run: () => Promise<{ text: string; image?: Buffer | null }>,
  ): Promise<boolean> => {
    const begun = Date.now();
    try {
      const { text, image } = await run();
      const result: StepResult = {
        phase,
        name,
        ok: true,
        durationMs: Date.now() - begun,
        detail: text,
      };
      if (image) result.screenshot = await saveImage(image);
      results.push(result);
      return true;
    } catch (error) {
      results.push({
        phase,
        name,
        ok: false,
        durationMs: Date.now() - begun,
        detail: errorMessage(error),
      });
      return false;
    }
  };

  const saveImage = async (image: Buffer): Promise<string> => {
    const file = `${id}-${String(results.length + 1).padStart(2, "0")}.png`;
    await fs.writeFile(path.join(outDir, file), image);
    return file;
  };

  const runStep = (phase: StepResult["phase"], step: Step): Promise<boolean> =>
    record(phase, step.name ?? step.tool, async () => {
      const deadline = Date.now() + (step.withinMs ?? 0);
      for (;;) {
        try {
          return await attempt(step);
        } catch (error) {
          if (Date.now() + DEFAULTS.qaRetryMs > deadline) throw error;
          await sleep(DEFAULTS.qaRetryMs);
        }
      }
    });

  const runPhase = async (phase: "setup" | "steps"): Promise<boolean> => {
    for (const step of scenario[phase]) {
      if (await runStep(phase, step)) continue;
      const last = results.at(-1);
      if (!step.optional || !last) return false;
      last.ok = true;
      last.detail = `skipped: ${last.detail}`;
    }
    return true;
  };

  await fs.mkdir(outDir, { recursive: true });
  let newErrors: (() => Promise<string[]>) | null = null;
  const watching = await record("checks", "watch consoles", async () => {
    newErrors = await watchErrors(options, scenario.failOnScriptErrors);
    return { text: scenario.failOnScriptErrors.join(", ") || "nothing to watch" };
  });

  if (watching && !((await runPhase("setup")) && (await runPhase("steps")))) {
    // Evidence only: a machine without a game window still reports the real failure above.
    const failed = results.at(-1);
    const shot = await callTool(client, "screenshot", {}).catch(() => null);
    if (failed && shot?.image) failed.screenshot = await saveImage(shot.image);
  }
  for (const step of scenario.cleanup) await runStep("cleanup", step);
  if (newErrors) {
    const collect: () => Promise<string[]> = newErrors;
    await record("checks", "no script errors", async () => {
      const errors = await collect();
      if (errors.length > 0) throw new Error(errors.join("\n"));
      return { text: "none" };
    });
  }

  return {
    name: scenario.name,
    ok: results.every(({ ok }) => ok),
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    steps: results,
  };
}
