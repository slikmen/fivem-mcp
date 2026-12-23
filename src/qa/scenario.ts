// A scenario is a list of calls to this server's own tools plus what each must
// return. Replaying one needs no AI, so the same file gives the same steps.

import { z } from "zod";

const stepSchema = z.strictObject({
  name: z.string().min(1).optional(),
  tool: z.string().min(1),
  args: z.record(z.string(), z.unknown()).default({}),
  /**
   * Subset the structured result must contain. Arrays must match in full length;
   * `{ "$matches": "regex" }` checks a string.
   */
  expect: z.unknown().optional(),
  /** Repeat the call until it passes, for at most this long. Only for calls that are safe to repeat. */
  withinMs: z.number().int().positive().max(300_000).optional(),
  /** Go on when it fails: for a menu that is open only sometimes. */
  optional: z.boolean().default(false),
});

export const scenarioSchema = z.strictObject({
  name: z.string().min(1),
  setup: z.array(stepSchema).default([]),
  steps: z.array(stepSchema).min(1),
  cleanup: z.array(stepSchema).default([]),
  /** Fail when these consoles print a script error while the scenario runs. */
  failOnScriptErrors: z.array(z.enum(["client", "server"])).default([]),
});

export type Step = z.infer<typeof stepSchema>;
export type Scenario = z.infer<typeof scenarioSchema>;

const patternSchema = z.strictObject({ $matches: z.string() });

const show = (value: unknown): string => JSON.stringify(value) ?? "nothing";

/** Null when `actual` contains `expected`, else where and how they differ. */
export function mismatch(expected: unknown, actual: unknown, path = "result"): string | null {
  const pattern = patternSchema.safeParse(expected);
  if (pattern.success) {
    return typeof actual === "string" && new RegExp(pattern.data.$matches).test(actual)
      ? null
      : `${path}: expected a match for /${pattern.data.$matches}/, got ${show(actual)}`;
  }
  if (typeof expected !== "object" || expected === null) {
    return Object.is(expected, actual)
      ? null
      : `${path}: expected ${show(expected)}, got ${show(actual)}`;
  }
  if (
    typeof actual !== "object" ||
    actual === null ||
    Array.isArray(expected) !== Array.isArray(actual)
  ) {
    return `${path}: expected ${show(expected)}, got ${show(actual)}`;
  }
  if (Array.isArray(expected) && Array.isArray(actual) && expected.length !== actual.length) {
    return `${path}: expected ${expected.length} items, got ${actual.length}: ${show(actual)}`;
  }
  const found = new Map(Object.entries(actual));
  for (const [key, value] of Object.entries(expected)) {
    const difference = mismatch(value, found.get(key), `${path}.${key}`);
    if (difference) return difference;
  }
  return null;
}

/** Replace every value that is exactly "$player" with the test player's server id. */
export function fillPlayer(value: unknown, player: number): unknown {
  if (value === "$player") return player;
  if (Array.isArray(value)) return value.map((entry) => fillPlayer(entry, player));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, fillPlayer(entry, player)]),
    );
  }
  return value;
}

export const usesPlayer = (value: unknown): boolean => show(value).includes('"$player"');
