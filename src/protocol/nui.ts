// NUI pages are Chromium frames, and the client serves the Chrome DevTools
// Protocol for them on localhost:13172. Going through it reads and clicks any
// resource's UI by its text, without pixel coordinates and without that
// resource having to cooperate (the bridge can only reach its own frame).

import { z } from "zod";
import { DEFAULTS } from "../defaults.js";
import { errorMessage } from "../util.js";

const targetsSchema = z.array(
  z.object({
    type: z.string(),
    webSocketDebuggerUrl: z.string().optional(),
  }),
);

const messageSchema = z.object({
  id: z.number().optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string() }).optional(),
});

const contextSchema = z.object({
  context: z.object({
    id: z.number(),
    origin: z.string(),
    auxData: z.object({ isDefault: z.boolean().optional() }).optional(),
  }),
});

const evaluationSchema = z.object({
  result: z.object({ value: z.unknown().optional() }),
  exceptionDetails: z
    .object({
      text: z.string(),
      exception: z.object({ description: z.string().optional() }).optional(),
    })
    .optional(),
});

/** Legacy serves pages from `https://cfx-nui-<resource>`, older manifests from `nui://<resource>`. */
export function isResourceOrigin(origin: string, resource: string): boolean {
  if (!URL.canParse(origin)) return false;
  const { protocol, hostname } = new URL(origin);
  const name = resource.toLowerCase();
  return protocol === "nui:"
    ? hostname.toLowerCase() === name
    : hostname.toLowerCase() === `cfx-nui-${name}`;
}

class CdpSession {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  readonly contexts: Array<{ id: number; origin: string }> = [];

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => this.receive(String(event.data)));
    socket.addEventListener("close", () => {
      for (const { reject } of this.pending.values()) reject(new Error("NUI devtools closed"));
      this.pending.clear();
    });
  }

  static open(url: string): Promise<CdpSession> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      const session = new CdpSession(socket);
      const timer = setTimeout(() => {
        socket.close();
        reject(new Error(`NUI devtools did not accept ${url}`));
      }, DEFAULTS.nuiTimeoutMs);
      socket.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(session);
      });
      socket.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error(`NUI devtools refused ${url}`));
      });
    });
  }

  private receive(raw: string): void {
    const message = messageSchema.parse(JSON.parse(raw));
    if (message.method === "Runtime.executionContextCreated") {
      const { context } = contextSchema.parse(message.params);
      if (context.auxData?.isDefault) this.contexts.push(context);
      return;
    }
    if (message.id === undefined) return;
    const waiter = this.pending.get(message.id);
    this.pending.delete(message.id);
    if (message.error) waiter?.reject(new Error(message.error.message));
    else waiter?.resolve(message.result);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`NUI devtools: ${method} timed out`));
      }, DEFAULTS.nuiTimeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    this.socket.close();
  }
}

/** Run a JS expression inside the NUI page of `resource` and return its JSON value. */
export async function evaluateInNui(
  devtoolsUrl: string,
  resource: string,
  expression: string,
): Promise<unknown> {
  let targets: z.infer<typeof targetsSchema>;
  try {
    const response = await fetch(`${devtoolsUrl}/json/list`, {
      signal: AbortSignal.timeout(DEFAULTS.nuiTimeoutMs),
    });
    targets = targetsSchema.parse(await response.json());
  } catch (error) {
    throw new Error(
      `no NUI devtools at ${devtoolsUrl} (${errorMessage(error)}) — is the FiveM client running on this machine?`,
    );
  }
  for (const target of targets) {
    if (!target.webSocketDebuggerUrl || !["page", "iframe"].includes(target.type)) continue;
    const session = await CdpSession.open(target.webSocketDebuggerUrl);
    try {
      // Existing contexts are announced before the reply to Runtime.enable.
      await session.send("Runtime.enable");
      const context = session.contexts.find(({ origin }) => isResourceOrigin(origin, resource));
      if (!context) continue;
      const evaluation = evaluationSchema.parse(
        await session.send("Runtime.evaluate", {
          expression,
          contextId: context.id,
          returnByValue: true,
          awaitPromise: true,
        }),
      );
      if (evaluation.exceptionDetails) {
        const { text, exception } = evaluation.exceptionDetails;
        throw new Error(exception?.description?.split("\n")[0] ?? text);
      }
      return evaluation.result.value;
    } finally {
      session.close();
    }
  }
  throw new Error(`resource '${resource}' has no NUI page loaded (is it started, with a ui_page?)`);
}
