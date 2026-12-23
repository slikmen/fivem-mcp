// Against a real MySQL or MariaDB: FIVEM_TEST_DB_URL=mysql://... pnpm test

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { Hub } from "../src/hub.js";
import { buildMcpServer } from "../src/server.js";
import { restoreDump } from "../src/tools/db.js";
import { useCleanups } from "./helpers/cleanups.js";
import { makeConfig } from "./helpers/config.js";

const dbUrl = process.env.FIVEM_TEST_DB_URL;
const cleanups = useCleanups();

async function connect(overrides: Partial<Config>) {
  const config = makeConfig(overrides);
  const hub = new Hub(config);
  const client = new Client({ name: "db", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), buildMcpServer(config, hub).connect(b)]);
  cleanups.push(() => client.close());
  return (name: string, sql: string, params: unknown[] = []) =>
    client.callTool({ name, arguments: { sql, params } });
}

it("without configuration, both tools say what to set", async () => {
  const call = await connect({});
  expect(await call("db_query", "SELECT 1")).toMatchObject({
    isError: true,
    content: [{ text: expect.stringMatching(/FIVEM_DB_URL/) }],
  });
  expect(await call("db_execute", "DELETE FROM x")).toMatchObject({
    isError: true,
    content: [{ text: expect.stringMatching(/FIVEM_DB_WRITE/) }],
  });
});

it("a dump is never restored over a database that is not named as a test database", async () => {
  const live = makeConfig({ dbUrl: "mysql://u:p@127.0.0.1:1/fivem", dbWrite: true });
  await expect(restoreDump(live, "SELECT 1")).rejects.toThrow(/refusing to overwrite/);
});

describe.skipIf(!dbUrl)("database tools on a real server", () => {
  it("restoring a dump twice gives the same rows", async () => {
    const config = makeConfig({ ...(dbUrl ? { dbUrl } : {}), dbWrite: true });
    const dump =
      "DROP TABLE IF EXISTS qa_dump; CREATE TABLE qa_dump (id INT); INSERT INTO qa_dump VALUES (1);";
    await restoreDump(config, dump);
    const call = await connect(config);
    await call("db_execute", "INSERT INTO qa_dump VALUES (2)");
    await restoreDump(config, dump);
    expect((await call("db_query", "SELECT id FROM qa_dump")).structuredContent).toEqual({
      rowCount: 1,
      rows: [{ id: 1 }],
    });
    await call("db_execute", "DROP TABLE qa_dump");
  });

  it("seeds with db_execute and reads back with db_query", async () => {
    const call = await connect({ ...(dbUrl ? { dbUrl } : {}), dbWrite: true });
    await call("db_execute", "DROP TABLE IF EXISTS qa_items");
    await call("db_execute", "CREATE TABLE qa_items (owner BIGINT, item VARCHAR(20), at DATETIME)");
    const insert = await call(
      "db_execute",
      "INSERT INTO qa_items VALUES (?, ?, '2026-12-23 10:00:00')",
      ["9007199254740993", "o'bread"],
    );
    expect(insert.structuredContent).toEqual({ affectedRows: 1 });
    expect(
      (await call("db_query", "SELECT * FROM qa_items WHERE item = ?", ["o'bread"]))
        .structuredContent,
    ).toEqual({
      rowCount: 1,
      rows: [{ owner: "9007199254740993", item: "o'bread", at: "2026-12-23 10:00:00" }],
    });

    for (const write of [
      "DELETE FROM qa_items",
      "INSERT INTO qa_items VALUES (1, 'x', NULL)",
      "DROP TABLE qa_items",
      "TRUNCATE qa_items",
      "/*! DROP TABLE qa_items */",
      "EXPLAIN DELETE FROM qa_items; DROP TABLE qa_items",
      "SELECT 1; DELETE FROM qa_items",
    ]) {
      expect((await call("db_query", write)).isError, write).toBe(true);
    }
    expect(
      (await call("db_query", "SELECT COUNT(*) AS n FROM qa_items")).structuredContent,
    ).toEqual({
      rowCount: 1,
      rows: [{ n: 1 }],
    });
    await call("db_execute", "DROP TABLE qa_items");
  });
});
