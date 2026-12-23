// Stands in for FXServer + the FiveM client: runs the unmodified bridge and
// loot-chest scripts in separate V8 contexts, joined by a fake event bus, with
// the NUI page in a real headless Chromium. Everything the runner touches
// (RCON, devtools, bridge protocol) goes over the real transports.

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { FakeRconServer } from "./fake-rcon.js";

const root = path.join(import.meta.dirname, "..", "..");
const PLAYER = 7;

export const chromePath = [
  process.env.CHROME_PATH ?? "",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((file) => file !== "" && existsSync(file));

type Handler = (...args: unknown[]) => unknown;

class Bus {
  private readonly handlers = new Map<string, Handler[]>();
  on = (name: string, handler: Handler): void => {
    this.handlers.set(name, [...(this.handlers.get(name) ?? []), handler]);
  };
  emit(name: string, args: unknown[]): void {
    const copy: unknown[] = structuredClone(args);
    for (const handler of this.handlers.get(name) ?? []) handler(...copy);
  }
}

export interface SimulatedGame {
  rconPort: number;
  devtoolsUrl: string;
  pressInteract: () => void;
  close: () => Promise<void>;
}

/** `patchServer` rewrites loot-chest/server.js, to prove a broken feature is caught. */
export async function startSimulatedGame(
  patchServer: (source: string) => string = (source) => source,
): Promise<SimulatedGame> {
  const server = new Bus();
  const client = new Bus();
  const nuiCallbacks = new Map<string, Handler>();
  const nuiStreams = new Set<http.ServerResponse>();
  const resources: Record<string, Record<string, Handler>> = { "loot-chest": {} };
  const convars: Record<string, string> = { mcpb_enabled: "true" };
  let position: [number, number, number] = [0, 0, 0];
  let interact = false;
  let command: Handler = () => undefined;
  let printed: string[] = [];
  const ticks: Handler[] = [];

  const shared = {
    Buffer,
    setTimeout,
    clearTimeout,
    AbortController,
    GetConvar: (name: string, fallback: string) => convars[name] ?? fallback,
    GetEntityCoords: () => position,
  };
  const exportsApi = new Proxy(
    (name: string, handler: Handler) => {
      const own = resources["loot-chest"];
      if (own) own[name] = handler;
    },
    { get: (_target, name) => resources[String(name)] },
  );
  const serverScope = () => {
    const scope = vm.createContext({
      ...shared,
      console: { log: (line: string) => printed.push(line) },
      exports: exportsApi,
      source: 0,
      RegisterCommand: (_name: string, handler: Handler) => {
        command = handler;
      },
      RegisterNetEvent: () => undefined,
      AddEventHandler: (name: string, handler: Handler) => server.on(name, withSource(handler)),
      TriggerClientEvent: (name: string, _player: number, ...args: unknown[]) =>
        client.emit(name, args),
      GetNumPlayerIndices: () => 1,
      GetPlayerFromIndex: () => String(PLAYER),
      GetPlayerName: () => "qa",
      GetPlayerPing: () => 1,
      GetResourceState: (name: string) => (name in resources ? "started" : "missing"),
      GetPlayerPed: () => 1,
      on: (name: string, handler: Handler) => server.on(name, withSource(handler)),
      onNet: (name: string, handler: Handler) => server.on(name, withSource(handler)),
      emitNet: (name: string, _player: number, ...args: unknown[]) => client.emit(name, args),
    });
    const withSource =
      (handler: Handler): Handler =>
      (...args) => {
        scope.source = PLAYER;
        try {
          return handler(...args);
        } finally {
          scope.source = 0;
        }
      };
    return scope;
  };
  const clientScope = () =>
    vm.createContext({
      ...shared,
      console: { log: () => undefined },
      PlayerPedId: () => 1,
      SetEntityCoords: (_ped: number, x: number, y: number, z: number) => {
        position = [x, y, z];
      },
      FreezeEntityPosition: () => undefined,
      HasCollisionLoadedAroundEntity: () => true,
      NetworkOverrideClockTime: () => undefined,
      NetworkClearClockTimeOverride: () => undefined,
      RegisterNetEvent: () => undefined,
      AddEventHandler: client.on,
      TriggerServerEvent: (name: string, ...args: unknown[]) => server.emit(name, args),
      onNet: client.on,
      emitNet: (name: string, ...args: unknown[]) => server.emit(name, args),
      setTick: (handler: Handler) => ticks.push(handler),
      DrawMarker: () => undefined,
      IsControlJustPressed: () => interact,
      SetNuiFocus: () => undefined,
      SendNUIMessage: (message: unknown) => {
        for (const stream of nuiStreams) stream.write(`data: ${JSON.stringify(message)}\n\n`);
      },
      RegisterNuiCallback: (name: string, handler: Handler) => nuiCallbacks.set(name, handler),
    });

  const load = async (scope: vm.Context, ...files: string[]) => {
    for (const file of files) {
      const source = await fs.readFile(path.join(root, file), "utf8");
      vm.runInContext(
        file === "examples/loot-chest/server.js" ? patchServer(source) : source,
        scope,
        {
          filename: file,
        },
      );
    }
  };
  const chest = "examples/loot-chest";
  await load(serverScope(), "bridge/server.js");
  await load(serverScope(), `${chest}/shared.js`, `${chest}/server.js`);
  await load(clientScope(), "bridge/client.js");
  await load(clientScope(), `${chest}/shared.js`, `${chest}/client.js`);

  const rcon = new FakeRconServer("pw", (line) => {
    printed = [];
    const [name, ...args] = line.split(" ");
    if (name === "mcpb") command(0, args);
    return printed.join("\n");
  });
  await rcon.listen();

  // The root page and the resource page have different hosts, as in the real NUI.
  const page = await fs.readFile(path.join(root, chest, "html/index.html"), "utf8");
  const web = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
    if (url.pathname === "/events") {
      response.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();
      nuiStreams.add(response);
    } else if (url.pathname.startsWith("/callback/")) {
      nuiCallbacks.get(url.pathname.slice("/callback/".length))?.({}, () => response.end("{}"));
    } else if (url.hostname === "root") {
      response
        .writeHead(200, { "content-type": "text/html" })
        .end(
          `<iframe src="http://cfx-nui-loot-chest:${url.port}/"></iframe><button>Take all</button>`,
        );
    } else {
      const shim = `<script>
        window.GetParentResourceName = () => "loot-chest";
        const realFetch = window.fetch;
        window.fetch = (target, init) => realFetch("/callback/" + new URL(target).pathname.slice(1), init);
        new EventSource("/events").onmessage = ({ data }) => window.postMessage(JSON.parse(data));
      </script>`;
      response
        .writeHead(200, { "content-type": "text/html" })
        .end(page.replace("<body>", `<body>${shim}`));
    }
  });
  await new Promise<void>((resolve) => web.listen(0, "127.0.0.1", resolve));
  const { port } = web.address() as AddressInfo;

  const profile = await fs.mkdtemp(path.join(os.tmpdir(), "nui-"));
  const { chrome, devtoolsUrl } = await startChrome(profile, `http://root:${port}/`);
  await waitUntil(() => nuiStreams.size > 0);

  return {
    rconPort: rcon.port,
    devtoolsUrl,
    pressInteract: () => {
      interact = true;
      for (const tick of ticks) tick();
      interact = false;
    },
    close: async () => {
      const exited = new Promise((resolve) => chrome.once("exit", resolve));
      chrome.kill();
      await exited;
      web.closeAllConnections();
      web.close();
      await rcon.close();
      await fs.rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}

async function startChrome(
  profile: string,
  url: string,
): Promise<{ chrome: ChildProcess; devtoolsUrl: string }> {
  if (!chromePath) throw new Error("no Chrome found; set CHROME_PATH");
  const chrome = spawn(chromePath, [
    "--headless=new",
    "--no-sandbox",
    "--no-proxy-server",
    "--no-first-run",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--host-resolver-rules=MAP * 127.0.0.1",
    url,
  ]);
  const devtoolsUrl = await new Promise<string>((resolve, reject) => {
    let output = "";
    chrome.once("exit", (code) => reject(new Error(`Chrome exited with ${code}: ${output}`)));
    chrome.stderr.on("data", (chunk) => {
      output += String(chunk);
      const match = /DevTools listening on ws:\/\/([^/]+)/.exec(output);
      if (match) resolve(`http://${match[1]}`);
    });
  });
  return { chrome, devtoolsUrl };
}

async function waitUntil(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error("the NUI page did not load");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
