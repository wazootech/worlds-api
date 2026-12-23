import { expect, it } from "vitest";
import type { CallOptions, ConnectorClient } from "@/lib/connector/client";
import { readPages } from "@/lib/connector/pages";
import { ResultReader } from "@/lib/connector/read";

/** A connector of someone else, which says what it likes. */
function hostile(count: number, page: string) {
  const asked: CallOptions[] = [];
  const call = async (
    _: string,
    path: string,
    body: string,
    options: CallOptions = {},
  ) => {
    // The first result is the check of the database's ID.
    const result = (rows: object[]) =>
      JSON.stringify({
        results: [[{ id: "con_1" }], rows].map((results) => ({
          results,
          meta: {},
        })),
      });
    if (path === "/v1/write") return result([]);
    if (body.includes("count(*)")) return result([{ n: count }]);
    asked.push(options);
    return page;
  };
  const reader = new ResultReader({
    call,
    storage: "con_1",
  } as never as ConnectorClient);
  const query = { rows: "", args: [], columns: ["a"] };
  return { asked, read: () => readPages(reader, query) };
}
const pageOf = (size: number) => JSON.stringify([[`t${"x".repeat(size)}`]]);

it("limits the bytes of each page", async () => {
  const { asked, read } = hostile(4, pageOf(10));
  expect(await read()).toHaveLength(4);
  for (const { maxAnswer } of asked) expect(maxAnswer).toBe(3_000_000);
});

it("stops when all pages together are too large", async () => {
  const { asked, read } = hostile(40, pageOf(2_500_000));
  await expect(read()).rejects.toMatchObject({ code: "ANSWER_TOO_LARGE" });
  // 16 MB, and at most the pages that were on their way.
  expect(asked.length).toBeLessThanOrEqual(9);
});

it("does not start when there are too many pages", async () => {
  const { asked, read } = hostile(41, pageOf(1));
  await expect(read()).rejects.toMatchObject({ code: "ANSWER_TOO_LARGE" });
  expect(asked).toEqual([]);
});
