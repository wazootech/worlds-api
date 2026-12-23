import { ConnectorFailure, parseAnswer } from "@/lib/connector/answer";
import { type Statement, statementsBody } from "@/lib/connector/arguments";
import { type ConnectorAccess, sendOnce } from "@/lib/connector/client";
import { resultsOf, type Row } from "@/lib/connector/results";
import {
  foreignObjects,
  IDENTITY_TABLE,
  type SchemaObject,
} from "./definitions";
import { ConnectionError, connectorProblem } from "./errors";

/** The protocol versions that our driver speaks. */
const PROTOCOLS = [1];
/** One check may take this long in all. */
const TIME = 10_000;
const MAX_ANSWER = 16_384;
/** The definitions of our own objects take about 5 KB. */
const MAX_DEFINITIONS = 65_536;

/** ConnectorStatus is what a connector says about itself. */
export type ConnectorStatus = {
  version: string;
  vectors: boolean;
  databaseBytes: number;
};

/** Probe asks a connector that isn't trusted yet, once and within its limits. */
export class Probe {
  private readonly end = Date.now() + TIME;

  constructor(private readonly access: ConnectorAccess) {}

  private send(
    method: string,
    path: string,
    body = "",
    maxAnswer = MAX_ANSWER,
  ): Promise<string> {
    const timeout = Math.max(this.end - Date.now(), 1);
    return sendOnce(this.access, method, path, body, { timeout, maxAnswer });
  }

  /** status checks that a connector answers, takes our key and is known. */
  async status(): Promise<ConnectorStatus> {
    let answer: Row;
    try {
      answer = parseAnswer(await this.send("GET", "/v1/status"));
    } catch (error) {
      throw connectorProblem(error);
    }
    const { protocol, version, vectors, databaseBytes } = answer;
    if (!PROTOCOLS.includes(Number(protocol))) {
      throw new ConnectionError("CONNECTOR_UNSUPPORTED");
    }
    if (typeof version !== "string" || !/^[\w.+-]{1,40}$/.test(version)) {
      throw new ConnectionError("CONNECTOR_UNREACHABLE");
    }
    return {
      version,
      vectors: vectors === true,
      databaseBytes: Number(databaseBytes) || 0,
    };
  }

  /** owner returns the ID of the storage that the database is, if any. */
  async owner(): Promise<string | undefined> {
    try {
      const [{ id } = {}] = await this.rows("SELECT id FROM wazoo_connection");
      return id === undefined ? undefined : String(id);
    } catch (error) {
      if (
        error instanceof ConnectorFailure &&
        error.message === "no such table: wazoo_connection"
      ) {
        return undefined;
      }
      throw connectorProblem(error);
    }
  }

  /** claim gives the database the ID of a storage, if it has none, and returns its ID. */
  async claim(storage: string): Promise<string> {
    const statements: Statement[] = [
      { sql: IDENTITY_TABLE, args: [] },
      {
        sql: "INSERT INTO wazoo_connection (id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM wazoo_connection)",
        args: [storage],
      },
      { sql: "SELECT id FROM wazoo_connection", args: [] },
    ];
    try {
      const text = await this.send(
        "POST",
        "/v1/write",
        statementsBody(statements),
      );
      return String(resultsOf(text, 3)[2].results[0]?.id);
    } catch (error) {
      throw connectorProblem(error);
    }
  }

  /** foreign names the objects in the database that aren't ours. */
  async foreign(): Promise<string[]> {
    const sql = "SELECT name, sql FROM sqlite_master ORDER BY name";
    try {
      const rows = await this.rows(sql, MAX_DEFINITIONS);
      return foreignObjects(
        rows.map((row): SchemaObject => ({
          name: String(row.name),
          sql: typeof row.sql === "string" ? row.sql : null,
        })),
      );
    } catch (error) {
      const tooMany =
        error instanceof ConnectorFailure && error.code === "ANSWER_TOO_LARGE";
      if (tooMany) return ["(more objects than we ever create)"];
      throw connectorProblem(error);
    }
  }

  private async rows(sql: string, maxAnswer?: number): Promise<Row[]> {
    const body = statementsBody([{ sql, args: [] }]);
    const text = await this.send("POST", "/v1/read", body, maxAnswer);
    return resultsOf(text, 1)[0].results;
  }
}
