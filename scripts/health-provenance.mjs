// Provenance on a real D1: one throwaway world, about five small writes.
// Imported by local-health.mjs. Deletes the world and the key when it is done.
import {
  assertCreated,
  assertOk,
  assertStatus,
  authHeaders,
  BASE_URL,
  test,
} from "./health-lib.mjs";

const WRITERS = 4;

/** call sends JSON to the API and returns the response. */
function call(method, path, headers, body) {
  return fetch(`${BASE_URL}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body && JSON.stringify(body),
  });
}

/** recordsOf returns the provenance records of a subject. */
async function recordsOf(path, headers, subject) {
  const res = await call("POST", `${path}/provenance`, headers, { subject });
  await assertOk(res);
  return (await res.json()).records;
}

await test("provenance records writes, corrections and overlapping imports", async () => {
  const created = await call("POST", "/api-keys", authHeaders(), {
    namespace: `health-provenance-${Date.now()}`,
    name: "health-provenance",
  });
  await assertCreated(created);
  const { token, uid } = await created.json();
  const key = { Authorization: `Bearer ${token}` };
  let path;
  try {
    const made = await call("POST", "/worlds", key, {
      displayName: "Health provenance",
      provenance: true,
    });
    await assertCreated(made);
    path = `/worlds/${(await made.json()).id}`;

    const data = '<urn:car> <urn:color> "red" .';
    await assertOk(await call("POST", `${path}/import`, key, { data }));
    const query =
      'DELETE { ?s ?p "red" } INSERT { ?s ?p "blue" } WHERE { ?s ?p "red" }';
    await assertOk(await call("POST", `${path}/sparql`, key, { query }));
    const car = await recordsOf(path, key, "urn:car");
    const blue = car.find((row) => row.object === "blue");
    if (blue?.type !== "write" || !blue.replacesFactId) {
      throw new Error(`The correction has no link: ${JSON.stringify(car)}`);
    }

    // Every import writes the same fact, so only one of them may record it.
    const same = { data: '<urn:door> <urn:state> "open" .' };
    const imports = await Promise.all(
      Array.from({ length: WRITERS }, () =>
        call("POST", `${path}/import`, key, same),
      ),
    );
    for (const res of imports) await assertOk(res);
    const door = await recordsOf(path, key, "urn:door");
    const [row] = door;
    if (door.length !== 1 || row.type !== "write" || row.writerKeyId !== uid) {
      throw new Error(
        `Expected one write by this key: ${JSON.stringify(door)}`,
      );
    }
  } finally {
    try {
      if (path) await assertStatus(await call("DELETE", path, key), 204);
    } finally {
      const gone = await call("DELETE", `/api-keys/${uid}`, authHeaders());
      await assertStatus(gone, 204);
    }
  }
});
