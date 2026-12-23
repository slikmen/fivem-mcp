import { describe, expect, it } from "vitest";
import { isResourceOrigin } from "../src/protocol/nui.js";
import { renderReport } from "../src/qa/report.js";
import { fillPlayer, mismatch, scenarioSchema } from "../src/qa/scenario.js";

describe("scenario expectations", () => {
  it("accepts a subset and says where a value differs", () => {
    expect(mismatch({ a: { b: 1 } }, { a: { b: 1, c: 2 }, d: 3 })).toBeNull();
    expect(mismatch({ a: { b: 1 } }, { a: { b: 2 } })).toBe("result.a.b: expected 1, got 2");
    expect(mismatch({ a: null }, {})).toBe("result.a: expected null, got nothing");
  });

  it("compares arrays in full length, so an empty list never passes for one row", () => {
    expect(mismatch([{ id: 1 }], [{ id: 1, x: 1 }])).toBeNull();
    expect(mismatch([], [1])).toMatch(/expected 0 items, got 1/);
    expect(mismatch({}, [])).toMatch(/expected \{\}, got \[\]/);
  });

  it("matches text by regex", () => {
    expect(mismatch({ $matches: "^1x" }, "1x bread")).toBeNull();
    expect(mismatch({ $matches: "^1x" }, undefined)).toMatch(/got nothing/);
  });

  it("fills in the player id at any depth, as a number", () => {
    expect(fillPlayer({ src: "$player", args: [["$player", "$players"]] }, 4)).toEqual({
      src: 4,
      args: [[4, "$players"]],
    });
  });

  it("rejects a misspelled key instead of skipping the check", () => {
    const steps = [{ tool: "wait", expected: {} }];
    expect(scenarioSchema.safeParse({ name: "x", steps }).success).toBe(false);
  });
});

it("NUI pages are matched on the exact resource", () => {
  expect(isResourceOrigin("https://cfx-nui-shop", "shop")).toBe(true);
  expect(isResourceOrigin("nui://shop/", "shop")).toBe(true);
  expect(isResourceOrigin("https://cfx-nui-shop-admin", "shop")).toBe(false);
  expect(isResourceOrigin("null", "shop")).toBe(false);
});

it("the report escapes what the game printed", () => {
  const html = renderReport([
    {
      name: "<b>",
      ok: false,
      startedAt: "now",
      durationMs: 1,
      steps: [
        {
          phase: "steps",
          name: "x",
          ok: false,
          durationMs: 1,
          detail: "<script>alert(1)</script>",
        },
      ],
    },
  ]);
  expect(html).toContain("1 of 1 scenarios failed");
  expect(html).not.toContain("<script>");
});
