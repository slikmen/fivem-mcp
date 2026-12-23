// Direct MySQL/MariaDB access to the test database: assert what a feature
// stored, and put known rows in place before a scenario.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import mysql, { type Connection, type ResultSetHeader } from "mysql2/promise";
import { z } from "zod";
import type { Config } from "../config.js";
import { DEFAULTS } from "../defaults.js";
import { DESTRUCTIVE, defineTool, READ_ONLY, structured, type ToolContext } from "./_shared.js";

// Two locks: DDL commits implicitly and so escapes a READ ONLY transaction
// (MariaDB runs DROP TABLE in one), while the transaction stops writes that
// start with a reading keyword, such as WITH ... DELETE.
const READING_STATEMENT = /^\s*(select|show|describe|desc|explain|with)\b/i;

const statement = {
  sql: z.string().min(1).describe("One SQL statement; use ? for values"),
  params: z
    .array(z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .optional()
    .describe("Values for the ? placeholders, in order"),
};

async function withConnection<T>(
  config: Config,
  run: (connection: Connection) => Promise<T>,
): Promise<T> {
  if (!config.dbUrl) {
    throw new Error(
      "no database configured — set FIVEM_DB_URL, e.g. mysql://qa:secret@127.0.0.1/fivem_test",
    );
  }
  const connection = await mysql.createConnection({
    uri: config.dbUrl,
    connectTimeout: DEFAULTS.dbTimeoutMs,
    dateStrings: true,
    supportBigNumbers: true,
  });
  try {
    return await run(connection);
  } finally {
    await connection.end();
  }
}

/** Replay a dump that carries its own DROP TABLE lines, as mysqldump writes by default. */
export async function restoreDump(config: Config, dump: string): Promise<void> {
  if (!config.dbUrl || !config.dbWrite) {
    throw new Error("resetting the database needs FIVEM_DB_URL and FIVEM_DB_WRITE=true");
  }
  const database = new URL(config.dbUrl).pathname.slice(1);
  if (!/test|qa/i.test(database)) {
    throw new Error(
      `refusing to overwrite database '${database}': its name must contain 'test' or 'qa'`,
    );
  }
  const connection = await mysql.createConnection({ uri: config.dbUrl, multipleStatements: true });
  try {
    await connection.query(dump);
  } finally {
    await connection.end();
  }
}

export function registerDbTools(server: McpServer, { config }: ToolContext): void {
  defineTool(
    server,
    "db_query",
    {
      title: "Read from the test database",
      description:
        "Run one SELECT/SHOW against FIVEM_DB_URL. Statements that write are " +
        `refused. Returns at most ${DEFAULTS.dbMaxRows} rows; rowCount is the full count.`,
      inputSchema: statement,
      outputSchema: {
        rowCount: z.number().int(),
        rows: z.array(z.record(z.string(), z.unknown())),
      },
      annotations: READ_ONLY,
    },
    async (args) => {
      if (!READING_STATEMENT.test(args.sql)) {
        throw new Error(
          "db_query only reads (SELECT, SHOW, DESCRIBE, EXPLAIN, WITH); use db_execute",
        );
      }
      const rows = await withConnection(config, async (connection) => {
        await connection.query("START TRANSACTION READ ONLY");
        const [result] = await connection.query({
          sql: args.sql,
          values: args.params ?? [],
          timeout: DEFAULTS.dbTimeoutMs,
        });
        return z.array(z.record(z.string(), z.unknown())).parse(result);
      });
      return structured({ rowCount: rows.length, rows: rows.slice(0, DEFAULTS.dbMaxRows) });
    },
  );

  defineTool(
    server,
    "db_execute",
    {
      title: "Change the test database",
      description:
        "Run one INSERT/UPDATE/DELETE against FIVEM_DB_URL, to seed or reset test data. " +
        "Refused unless FIVEM_DB_WRITE=true. Never point this at a live database.",
      inputSchema: statement,
      outputSchema: { affectedRows: z.number().int() },
      annotations: DESTRUCTIVE,
    },
    async (args) => {
      if (!config.dbWrite) {
        throw new Error("database writes are off — set FIVEM_DB_WRITE=true (test databases only)");
      }
      const affectedRows = await withConnection(config, async (connection) => {
        const [result] = await connection.query<ResultSetHeader>({
          sql: args.sql,
          values: args.params ?? [],
          timeout: DEFAULTS.dbTimeoutMs,
        });
        return result.affectedRows ?? 0;
      });
      return structured({ affectedRows });
    },
  );
}
