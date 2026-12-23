// The example scenario, replayed by the real runner through the real MCP
// server, against the simulated game. Only the Windows keyboard and the window
// capture are mocked.

import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { Hub } from "../src/hub.js";
import { runScenario, type ScenarioResult } from "../src/qa/runner.js";
import { scenarioSchema } from "../src/qa/scenario.js";
import { buildMcpServer } from "../src/server.js";
import { useCleanups } from "./helpers/cleanups.js";
import { makeConfig } from "./helpers/config.js";
import { chromePath, startSimulatedGame } from "./helpers/simulated-game.js";

const keyboard = vi.hoisted(() => ({ press: (): void => undefined }));
vi.mock("../src/win/win32.js", async (original) => ({
  ...(await original<typeof import("../src/win/win32.js")>()),
  findGameWindow: () => ({ hwnd: 1n, title: "FiveM", pid: 1 }),
  foregroundHwnd: () => 1n,
  pressKey: async () => keyboard.press(),
  captureWindow: () => ({
    pixels: Buffer.alloc(8 * 8 * 4, 200),
    width: 8,
    height: 8,
    method: "test",
    brightness: 1,
  }),
}));

const example = readFileSync(
  path.join(import.meta.dirname, "../examples/loot-chest/scenario.json"),
  "utf8",
);

describe.skipIf(!chromePath)("loot chest scenario on a simulated game", { timeout: 60_000 }, () => {
  const cleanups = useCleanups();

  async function setup(patchServer?: (source: string) => string) {
    const outDir = mkdtempSync(path.join(os.tmpdir(), "qa-"));
    cleanups.push(() => rmSync(outDir, { recursive: true, force: true }));
    const game = await startSimulatedGame(patchServer);
    cleanups.push(game.close);
    keyboard.press = game.pressInteract;
    const serverLogFile = path.join(outDir, "server.log");
    await writeFile(serverLogFile, "SCRIPT ERROR: from before this run\n");
    const config = makeConfig({
      rconPort: game.rconPort,
      rconPassword: "pw",
      nuiDevtoolsUrl: game.devtoolsUrl,
      serverLogFile,
    });
    const hub = new Hub(config);
    cleanups.push(() => hub.closeAll());
    const client = new Client({ name: "qa", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(a), buildMcpServer(config, hub).connect(b)]);
    cleanups.push(() => client.close());
    const run = (change: object = {}): Promise<ScenarioResult> =>
      runScenario(
        scenarioSchema.parse({ ...JSON.parse(example), failOnScriptErrors: ["server"], ...change }),
        { client, outDir, id: "1", serverLogFile },
      );
    return { client, outDir, run, serverLogFile };
  }

  const failures = (result: ScenarioResult) =>
    result.steps.filter(({ ok }) => !ok).map(({ name, detail }) => `${name}: ${detail}`);

  it("passes ten times in a row on working loot code", async () => {
    const { run, outDir } = await setup();
    for (let round = 0; round < 10; round++) expect(failures(await run())).toEqual([]);
    expect(readFileSync(path.join(outDir, "1-08.png")).subarray(1, 4).toString()).toBe("PNG");
  });

  it("fails on the inventory step, with a screenshot, when the loot code loses an item", async () => {
    const { run } = await setup((source) => source.replace("(items[item] ?? 0) + count", "1"));
    const result = await run();
    expect(failures(result)).toEqual([
      "the loot is in the inventory: result.data.water: expected 2, got 1",
    ]);
    expect(result.steps.find(({ ok }) => !ok)?.screenshot).toMatch(/\.png$/);
    expect(result.steps.at(-2)?.phase).toBe("cleanup");
  });

  it("goes on after an optional step fails, and says that it was skipped", async () => {
    const { run } = await setup();
    const step = { name: "maybe", tool: "nui_click", args: { label: "Not there" } };
    const { setup: before } = JSON.parse(example);
    const result = await run({ setup: [{ ...step, optional: true }, ...before] });
    expect(failures(result)).toEqual([]);
    expect(result.steps.find(({ name }) => name === "maybe")?.detail).toMatch(/^skipped: /);
    expect(failures(await run({ setup: [step] }))).toHaveLength(1);
  });

  it("fails on a script error printed during the run, not on older ones", async () => {
    const { run, serverLogFile } = await setup();
    const press = keyboard.press;
    keyboard.press = () => {
      appendFileSync(serverLogFile, "SCRIPT ERROR: fresh\n");
      press();
    };
    expect(failures(await run())).toEqual(["no script errors: server SCRIPT ERROR: fresh"]);
  });

  it("nui_click names what is clickable instead of clicking another page or a hidden button", async () => {
    const { client } = await setup();
    const click = (args: Record<string, unknown>) =>
      client.callTool({ name: "nui_click", arguments: args });
    expect(await click({ resource: "loot-chest", label: "Take all" })).toMatchObject({
      isError: true,
      content: [
        { text: expect.stringMatching(/0 visible elements match .*clickable now: nothing/) },
      ],
    });
    expect(await click({ resource: "nope", label: "Take all" })).toMatchObject({
      isError: true,
      content: [{ text: expect.stringMatching(/has no NUI page/) }],
    });
  });
});
