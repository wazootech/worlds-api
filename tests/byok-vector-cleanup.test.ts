import { buildSearchResultId } from "@wazootech/worlds-cloudflare";
import { describe, expect, it, vi } from "vitest";
import { getWorldState, setWorldState } from "@/lib/embeddings/store";
import { modelKey } from "@wazootech/worlds-sdk";
import { modelVectorId } from "@/lib/embeddings/vectors";
import {
  clearSdkCache,
  getWorldSdk,
  resolveWorldDatabase,
} from "@/lib/world-db";
import {
  addWorld,
  chunkRows,
  db,
  deleteQuokka,
  http,
  importTurtle,
  KEPT,
  makeEnv,
  MODEL,
  REMOVED,
  search,
  seedReadyWorld,
  SECRET_KEY,
  useCleanupHarness,
  vectorize,
  WORLD_A,
  WORLD_B,
} from "./helpers/byok-cleanup-harness";

// Runs the real @wazootech/worlds-cloudflare engine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

useCleanupHarness();

describe("physical vector ids", () => {
  it("match what the installed @wazootech/worlds-cloudflare writes and deletes", async () => {
    // One model per world, in the per-model layout (worlds-sdk-ts#411).
    const env = makeEnv();
    await seedReadyWorld(env);

    // Written by the package: keys are its physical ids, and the metadata
    // holds the result id and the chunk that cleanup computes them from.
    const written = [...vectorize.store.entries()];
    expect(written).toHaveLength(2);
    for (const [id, { metadata }] of written) {
      const { subject, predicate, graph, value, result_id, model_key } =
        metadata;
      expect(model_key).toBe(modelKey(MODEL));
      expect(
        await buildSearchResultId({
          subject: subject!,
          predicate: predicate!,
          graph: graph!,
          text: value!,
        }),
      ).toBe(result_id);
      expect(id).toBe(await modelVectorId(WORLD_A, result_id!, MODEL));
      expect(id).toMatch(/^v\.[A-Za-z0-9_-]{43}\.m[0-9a-z]{13}$/);
    }

    // Deleted by the package: a reindex removes only the vector it does not
    // write again (worlds-cloudflare#168). Dropping one quad row behind the
    // package's back leaves its chunk, so exactly that vector is stale.
    // Calling the SDK directly leaves this repository's own cleanup out of it.
    db.raw
      .prepare(
        "DELETE FROM quads WHERE quad_id IN (SELECT quad_id FROM chunks WHERE world_id = ? AND value = ?)",
      )
      .run(WORLD_A, REMOVED);
    const stale = written.find(
      ([, { metadata }]) => metadata.value === REMOVED,
    );
    const deleteByIds = vi.spyOn(vectorize, "deleteByIds");
    const ref = await resolveWorldDatabase(env, WORLD_A);
    const sdk = await getWorldSdk(env, ref!, undefined, { forReindex: true });
    await sdk.reindex!();
    expect(deleteByIds.mock.calls.flatMap(([ids]) => ids)).toEqual([stale![0]]);
  });
});

describe("vectors do not outlive deleted triples", () => {
  it("SPARQL delete removes the vector, its metadata text, and the orphaned chunk", async () => {
    const env = makeEnv();
    await seedReadyWorld(env);

    const res = await deleteQuokka(env, WORLD_A);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.ok).toBe(true);
    expect(body.vectorCleanup).toMatchObject({ attempted: 1, deleted: 1 });

    expect(vectorize.texts(WORLD_A)).toEqual([KEPT]);
    expect(chunkRows(WORLD_A).map((r) => r.value)).toEqual([KEPT]);
    const found = await search(env, WORLD_A, "quokka bamboo");
    expect(JSON.stringify(found)).not.toContain("quokka");
  });

  it("delete credential, delete triples, re-PUT key: removed text is never returned", async () => {
    const env = makeEnv();
    await seedReadyWorld(env);

    // Revoke the credential: no embedder can exist from here on.
    const revoke = await http(
      env,
      "ns-admin",
      "/namespaces/ns-1/embedding-providers/openai",
      { method: "DELETE" },
    );
    expect(revoke.status).toBe(204);
    expect(await getWorldState(env, WORLD_A)).toMatchObject({
      state: "stale",
      stale_reason: "credential_revoked",
    });
    const withoutCredential = await http(env, "w-token", `/worlds/${WORLD_A}`);
    const withoutCredentialBody = await withoutCredential.json();
    expect(withoutCredentialBody).toMatchObject({
      embeddingStatus: "no_credential",
    });
    expect(withoutCredentialBody).not.toHaveProperty("embeddingStatusReason");

    // Triples are deleted while there is no embedder. Cleanup must not depend
    // on one: it is gated on the Vectorize binding.
    clearSdkCache();
    const del = await deleteQuokka(env, WORLD_A);
    expect(del.status).toBe(200);
    expect(vectorize.texts(WORLD_A)).toEqual([KEPT]);

    // Re-PUT a key. The world stays stale until reindex: nothing from before
    // the revoke becomes live again.
    const put = await http(
      env,
      "ns-admin",
      "/namespaces/ns-1/embedding-providers/openai",
      {
        method: "PUT",
        body: JSON.stringify({ apiKey: SECRET_KEY }),
      },
    );
    expect(put.status).toBe(200);
    clearSdkCache();
    const world = await http(env, "w-token", `/worlds/${WORLD_A}`);
    expect(await world.json()).toMatchObject({
      embeddingStatus: "stale",
      embeddingStatusReason: "credential_revoked",
    });

    const found = await search(env, WORLD_A, "quokka bamboo shoots");
    expect(found.mode).toBe("keyword");
    expect(JSON.stringify(found)).not.toContain("quokka");
  });

  it("is gated on the vector binding, not on an embedder: no KEK still clean", async () => {
    const env = makeEnv();
    await seedReadyWorld(env);

    const noEmbedder = makeEnv({ EMBEDDING_KEK_V1: undefined });
    clearSdkCache();
    const res = await deleteQuokka(noEmbedder, WORLD_A);
    expect(res.status).toBe(200);
    expect(vectorize.texts(WORLD_A)).toEqual([KEPT]);
  });

  it("a Vectorize outage is reported, keeps the rows needed to retry, and fails safe to stale", async () => {
    const env = makeEnv();
    await seedReadyWorld(env);
    vectorize.failDelete = true;

    const res = await deleteQuokka(env, WORLD_A);
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.vectorCleanup).toMatchObject({ failed: 1, deleted: 0 });
    expect(body.vectorCleanup.errors.join()).toContain("delete");
    // Fail safe: the vector is still there but the world no longer serves it.
    expect(vectorize.texts(WORLD_A)).toContain(REMOVED);
    expect(await getWorldState(env, WORLD_A)).toMatchObject({
      state: "stale",
      stale_reason: "cleanup_failed",
      reindex_cursor: null,
    });
    const world = await http(env, "w-token", `/worlds/${WORLD_A}`);
    expect(await world.json()).toMatchObject({
      embeddingStatus: "stale",
      embeddingStatusReason: "cleanup_failed",
    });
    clearSdkCache();
    const found = await search(env, WORLD_A, "quokka bamboo");
    expect(found.mode).toBe("keyword");
    // The orphan row is the only way to find the id again: it must remain.
    expect(chunkRows(WORLD_A).map((r) => r.value)).toContain(REMOVED);

    // Retry once Vectorize is back (reindex runs the same cleanup first).
    vectorize.failDelete = false;
    const retry = await http(env, "w-token", `/worlds/${WORLD_A}/reindex`, {
      method: "POST",
    });
    expect(retry.status).toBe(200);
    // The retry's purge now succeeds (worlds-cloudflare#165), so the world is
    // whole again; before, the purge always failed and left it partial.
    expect(await getWorldState(env, WORLD_A)).toMatchObject({ state: "ready" });
    const ready = await http(env, "w-token", `/worlds/${WORLD_A}`);
    const readyBody = await ready.json();
    expect(readyBody).toMatchObject({ embeddingStatus: "ready" });
    expect(readyBody).not.toHaveProperty("embeddingStatusReason");
    expect(vectorize.texts(WORLD_A)).toEqual([KEPT]);
    expect(chunkRows(WORLD_A).map((r) => r.value)).toEqual([KEPT]);
  });

  it("never touches another world's vectors that carry the same text", async () => {
    const env = makeEnv();
    await addWorld(WORLD_B, "ns-1");
    await seedReadyWorld(env, WORLD_A);
    await setWorldState(env, WORLD_B, "ready", MODEL);
    expect((await importTurtle(env, WORLD_B, REMOVED)).status).toBe(200);
    expect(vectorize.texts(WORLD_B)).toEqual([REMOVED]);

    await deleteQuokka(env, WORLD_A);
    expect(vectorize.texts(WORLD_A)).toEqual([KEPT]);
    expect(vectorize.texts(WORLD_B)).toEqual([REMOVED]);
  });

  it("worlds that never had embedding state are left alone (inert)", async () => {
    const env = makeEnv();
    const res = await importTurtle(env, WORLD_A, REMOVED, KEPT);
    expect(res.status).toBe(200);
    expect(vectorize.store.size).toBe(0);
    const del = await deleteQuokka(env, WORLD_A);
    expect(((await del.json()) as any).vectorCleanup).toBeUndefined();
    expect(vectorize.deleteCalls).toBe(0);
  });
});
