import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// FiveM runs a resource's script in the global scope, so a top-level name there replaces the
// runtime's own. A function `emit` broke every call_export: the runtime looks exports up with it.
const RUNTIME = ["emit", "emitNet", "on", "onNet", "once", "exports", "source", "Player", "Entity"];

it.each(["server", "client"])("bridge/%s.js replaces nothing of the runtime", (half) => {
  const code = readFileSync(new URL(`../bridge/${half}.js`, import.meta.url), "utf8");
  const declared = [...code.matchAll(/^(?:async )?(?:function|const|let|var|class) (\w+)/gm)];
  expect(declared.length).toBeGreaterThan(0);
  expect(declared.map(([, name]) => name).filter((name) => RUNTIME.includes(name ?? ""))).toEqual(
    [],
  );
});
