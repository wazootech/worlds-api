import { describe, expect, it } from "vitest";
import { foreignObjects } from "@/lib/connections/definitions";
import { ConnectionError, connectorProblem } from "@/lib/connections/errors";
import { ConnectorFailure } from "@/lib/connector/answer";
import { CHUNKS_BY_WORLD } from "@/lib/purge-data";

describe("foreignObjects", () => {
  const index = { name: "idx_chunks_world_quad", sql: CHUNKS_BY_WORLD };

  it("allows what our own code creates, and SQLite's own objects", () => {
    const own = [index, { name: "sqlite_autoindex_quads_1", sql: null }];
    expect(foreignObjects(own)).toEqual([]);
  });

  it("names what isn't ours, and what only has the name of ours", () => {
    const notes = { name: "notes", sql: "CREATE TABLE notes (a)" };
    const changed = {
      name: index.name,
      sql: "CREATE UNIQUE INDEX idx_chunks_world_quad ON chunks(quad_id)",
    };
    expect(foreignObjects([notes, changed]).sort()).toEqual([
      index.name,
      "notes",
    ]);
  });
});

describe("connectorProblem", () => {
  it.each([
    ["UNAUTHORIZED", "CONNECTOR_REFUSED"],
    ["REQUEST_EXPIRED", "CONNECTOR_REFUSED"],
    ["DAILY_LIMIT", "DAILY_LIMIT"],
    ["UNREACHABLE", "CONNECTOR_UNREACHABLE"],
  ] as const)("names a failure with %s", (code, expected) => {
    const problem = connectorProblem(new ConnectorFailure(code, "text"));
    expect(problem).toBeInstanceOf(ConnectionError);
    expect(problem.code).toBe(expected);
  });

  it("passes on any other error", () => {
    const bug = new TypeError("bug");
    expect(() => connectorProblem(bug)).toThrow(bug);
  });
});
