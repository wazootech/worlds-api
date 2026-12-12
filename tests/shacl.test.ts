import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  addApiKey,
  addWorld,
  db,
  http,
  makeEnv,
  useCleanupHarness,
  WORLD_A,
  WORLD_B,
} from "./helpers/byok-cleanup-harness";
import { readJson } from "./helpers/json";

// Runs the real @wazootech/worlds-cloudflare engine and SHACL validator.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

const PREFIXES = `
  PREFIX ex: <http://example.org/>
  PREFIX sh: <http://www.w3.org/ns/shacl#>
`;
const SHAPES = "https://wazoo.dev/ns/worlds#shapes";
const PERSON = `
  ex:Person1 a sh:NodeShape ; sh:targetClass ex:Person ; sh:property ex:Name1 .
  ex:Name1 sh:path ex:name ; sh:minCount 1 ; sh:message "A person needs a name." .
`;

interface Failure {
  error: {
    code: string;
    message: string;
    violationCount?: number;
    violations?: Array<Record<string, string>>;
  };
}

const call = (token: string, path: string, body: unknown, method = "POST") =>
  http(makeEnv(), token, `/worlds/${path}`, {
    method,
    body: JSON.stringify(body),
  });
const update = (body: string, token = "w-token") =>
  call(token, `${WORLD_A}/sparql`, { query: PREFIXES + body });
const importData = (data: string, extra = {}) =>
  call("w-token", `${WORLD_A}/import`, { data: PREFIXES + data, ...extra });
const addShapes = (shapes: string) =>
  update(`INSERT DATA { GRAPH <${SHAPES}> { ${shapes} } }`);
const setShacl = (shacl: boolean) =>
  call("w-token", WORLD_A, { shacl }, "PATCH");

async function refused(res: Response): Promise<Failure["error"]> {
  expect(res.status).toBe(422);
  return (await readJson<Failure>(res)).error;
}

function storedPeople(): number {
  const row = db.raw
    .prepare(
      "SELECT COUNT(*) AS n FROM quads WHERE o LIKE '%/Person' AND g = ''",
    )
    .get() as { n: number };
  return row.n;
}

beforeEach(() => {
  db.raw.exec("DELETE FROM world_shacl");
});

describe("the shacl setting", () => {
  const shown = async () => {
    const one = await readJson<{ shacl: boolean }>(
      await http(makeEnv(), "w-token", `/worlds/${WORLD_A}`),
    );
    const list = await readJson<{ worlds: Array<{ shacl: boolean }> }>(
      await http(makeEnv(), "w-token", "/worlds"),
    );
    return [one.shacl, ...list.worlds.map((world) => world.shacl)];
  };

  it("is on by default, and shown on the world, in lists and after changes", async () => {
    expect(await shown()).toEqual([true, true]);
    const off = await setShacl(false);
    expect((await readJson<{ shacl: boolean }>(off)).shacl).toBe(false);
    expect(await shown()).toEqual([false, false]);
    await setShacl(true);
    expect(await shown()).toEqual([true, true]);
  });

  it("can be turned off when creating a world", async () => {
    const create = async (body: object) =>
      readJson<{ id: string; shacl: boolean }>(
        await http(makeEnv(), "w-token", "/worlds", {
          method: "POST",
          body: JSON.stringify(body),
        }),
      );
    expect((await create({})).shacl).toBe(true);
    const world = await create({ shacl: false });
    expect(world.shacl).toBe(false);
    const read = await http(makeEnv(), "w-token", `/worlds/${world.id}`);
    expect((await readJson<{ shacl: boolean }>(read)).shacl).toBe(false);
  });

  it("applies to the next write in every isolate", async () => {
    await addShapes(PERSON);
    expect((await update("INSERT DATA { ex:bob a ex:Person }")).status).toBe(
      422,
    );
    // Set in the database only, as if another isolate had handled the PATCH.
    db.raw.prepare("INSERT INTO world_shacl VALUES (?, 0, 'now')").run(WORLD_A);
    expect((await update("INSERT DATA { ex:bob a ex:Person }")).status).toBe(
      200,
    );
    db.raw.exec("UPDATE world_shacl SET enabled = 1");
    expect((await update("INSERT DATA { ex:cat a ex:Person }")).status).toBe(
      422,
    );
    expect(storedPeople()).toBe(1);
  });
});

describe("writes that break a shape", () => {
  const bob = {
    focusNode: "http://example.org/bob",
    path: "http://example.org/name",
    constraint: "MinCount",
    shape: "http://example.org/Name1",
    message: "A person needs a name.",
  };

  it("get a 422 that says what is wrong, and store nothing", async () => {
    await addShapes(PERSON);
    const bodies = [
      await update("INSERT DATA { ex:bob a ex:Person }"),
      await importData("ex:bob a ex:Person ."),
      await importData("", {
        contentType: "application/json",
        data: JSON.stringify([
          {
            subject: "http://example.org/bob",
            predicate: "http://www.w3.org/1999/02/22-rdf-syntax-ns#type",
            object: "http://example.org/Person",
          },
        ]),
      }),
    ];
    for (const res of bodies) {
      expect(await refused(res)).toEqual({
        code: "SHACL_VIOLATION",
        retryable: false,
        message: expect.stringContaining("A person needs a name."),
        violationCount: 1,
        violations: [bob],
      });
    }
    expect(storedPeople()).toBe(0);
    const ok = await importData('ex:bob a ex:Person ; ex:name "Bob" .');
    expect(ok.status).toBe(200);
  });

  it("list at most 20 violations, with long texts shortened", async () => {
    await addShapes(`
      ex:S a sh:NodeShape ; sh:targetSubjectsOf ex:code ; sh:property ex:P .
      ex:P sh:path ex:code ; sh:maxLength 5 .
    `);
    const facts = Array.from(
      { length: 25 },
      (_, i) => `ex:n${i} ex:code "${"x".repeat(5_000)}" .`,
    );
    const error = await refused(await importData(facts.join("\n")));
    expect(error.violationCount).toBe(25);
    expect(error.violations).toHaveLength(20);
    expect(error.violations![0]!.value).toBe(`${"x".repeat(500)}…`);
    expect(JSON.stringify(error).length).toBeLessThan(30_000);
  });

  it("say nothing about stored facts to a key that can't read them", async () => {
    await update('INSERT DATA { ex:ann ex:secret "opal" }');
    await addApiKey("write-only", "ns-1", ["data:write"]);
    // Allows no value at all, so the next write to Ann reports each one.
    const shape = `
      ex:S a sh:NodeShape ; sh:targetSubjectsOf ex:ping ; sh:property ex:P .
      ex:P sh:path ex:secret ; sh:in () .
    `;
    const added = await update(
      `INSERT DATA { GRAPH <${SHAPES}> { ${shape} } }`,
      "write-only",
    );
    expect(added.status).toBe(200);
    const ping = "INSERT DATA { ex:ann ex:ping 1 }";
    const hidden = await refused(await update(ping, "write-only"));
    expect(Object.keys(hidden).sort()).toEqual([
      "code",
      "message",
      "retryable",
    ]);
    expect(JSON.stringify(hidden)).not.toContain("opal");
    expect(hidden.message).toContain("data:read");
    const full = await refused(await update(ping));
    expect(full.violations![0]!.value).toContain("opal");
  });

  it("don't concern other worlds", async () => {
    await addShapes(PERSON);
    await addWorld(WORLD_B, "ns-2");
    await addApiKey("other-token", "ns-2", ["data:read", "data:write"]);
    const res = await call("other-token", `${WORLD_B}/sparql`, {
      query: `${PREFIXES} INSERT DATA { ex:bob a ex:Person }`,
    });
    expect(res.status).toBe(200);
  });
});

describe("shapes", () => {
  it("that can't be used are refused, with the problems listed", async () => {
    const error = await refused(
      await addShapes("ex:S a sh:NodeShape ; sh:minCuont 1 ."),
    );
    expect(error.code).toBe("INVALID_SHAPES");
    expect(error.message).toContain("minCuont");
  });

  it("can't have very large patterns", async () => {
    const error = await refused(
      await addShapes(`
        ex:S a sh:NodeShape ; sh:targetSubjectsOf ex:code ; sh:property ex:P .
        ex:P sh:path ex:code ; sh:pattern "a{600}b{600}" .
      `),
    );
    expect(error.code).toBe("INVALID_SHAPES");
    expect(error.message).toContain("too complex");
  });

  it("list at most 20 of their problems", async () => {
    const bad = Array.from(
      { length: 25 },
      (_, i) => `ex:S${i} a sh:NodeShape ; sh:oops${i} 1 .`,
    );
    const error = await refused(await addShapes(bad.join("\n")));
    expect(error.message).toMatch(/[(]and [0-9]+ more[)]$/);
  });

  it("can be replaced in one update", async () => {
    await addShapes(PERSON);
    const res = await update(
      `DROP GRAPH <${SHAPES}> ; INSERT DATA { GRAPH <${SHAPES}> {
        ex:S a sh:NodeShape ; sh:targetClass ex:Dog ; sh:property ex:P .
        ex:P sh:path ex:tag ; sh:minCount 1 . } }`,
    );
    expect(res.status).toBe(200);
    expect((await update("INSERT DATA { ex:bob a ex:Person }")).status).toBe(
      200,
    );
    expect((await update("INSERT DATA { ex:rex a ex:Dog }")).status).toBe(422);
  });

  it("can be imported as TriG", async () => {
    const res = await importData(`GRAPH <${SHAPES}> { ${PERSON} }`, {
      contentType: "application/trig",
    });
    expect(res.status).toBe(200);
    expect((await update("INSERT DATA { ex:bob a ex:Person }")).status).toBe(
      422,
    );
  });
});

describe("a check that would read too much", () => {
  it("gets a 422 with its own code", async () => {
    await addShapes(`
      ex:S a sh:NodeShape ; sh:targetClass ex:Hub ; sh:property ex:P .
      ex:P sh:path ex:link ; sh:nodeKind sh:IRI .
    `);
    await update("INSERT DATA { ex:hub ex:link ex:n0 }");
    const insert = db.raw.prepare(
      `INSERT INTO quads (quad_id, s, s_type, p, o, o_type, g, g_type, world_id)
       VALUES (?, 'http://example.org/hub', 'NamedNode', 'http://example.org/link', ?, 'NamedNode', '', 'DefaultGraph', ?)`,
    );
    db.raw.exec("BEGIN");
    for (let i = 1; i <= 50_000; i++) {
      insert.run(`q2.test${i}`, `http://example.org/n${i}`, WORLD_A);
    }
    db.raw.exec("COMMIT");
    const error = await refused(
      await update("INSERT DATA { ex:hub a ex:Hub }"),
    );
    expect(error.code).toBe("SHACL_LIMIT_EXCEEDED");
    expect(error.message).toContain("50000");
  });
});
