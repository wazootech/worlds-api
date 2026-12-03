import { describe, expect, it } from "vitest";
import {
  ApiKeyCreateRequestSchema,
  CreateWorldRequestSchema,
  ImportRequestSchema,
  SearchRequestSchema,
  SparqlRequestSchema,
  UpdateWorldRequestSchema,
  WorldResourceSchema,
  WORLD_ID_PATTERN,
  worldIdParam,
} from "@/lib/schemas";
import { newWorldId } from "@/lib/db";

const WORLD_ID = "w_00000000000000000000000001";

describe("CreateWorldRequestSchema", () => {
  it("accepts a minimal create world request", () => {
    const result = CreateWorldRequestSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("accepts with all optional fields", () => {
    const result = CreateWorldRequestSchema.safeParse({
      displayName: "My World",
      embeddingModel: "openai/text-embedding-3-small",
      chunkSize: 1000,
      topK: 20,
      minScore: 0.0,
    });
    expect(result.success).toBe(true);
  });

  it("strips a client-supplied worldId and databaseUrl (server provisions storage)", () => {
    const result = CreateWorldRequestSchema.safeParse({
      id: "w_00000000000000000000000001",
      worldId: "my-world",
      slug: "my-world",
      databaseUrl: "d1://example.com",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty("id");
      expect(result.data).not.toHaveProperty("worldId");
      expect(result.data).not.toHaveProperty("slug");
      expect(result.data).not.toHaveProperty("databaseUrl");
    }
  });

  it("strips a client-supplied namespace", () => {
    const result = CreateWorldRequestSchema.safeParse({
      namespace: "my-namespace",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty("namespace");
    }
  });
});

describe("UpdateWorldRequestSchema", () => {
  it("accepts valid update with displayName", () => {
    const result = UpdateWorldRequestSchema.safeParse({
      displayName: "Updated Name",
    });
    expect(result.success).toBe(true);
  });

  it("accepts empty update body (fields validated at route level)", () => {
    const result = UpdateWorldRequestSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it("rejects empty displayName", () => {
    const result = UpdateWorldRequestSchema.safeParse({
      displayName: "",
    });
    expect(result.success).toBe(false);
  });

  it("strips a public namespace field", () => {
    const result = UpdateWorldRequestSchema.safeParse({
      displayName: "Name",
      namespace: "my-namespace",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty("namespace");
    }
  });
});

describe("SearchRequestSchema", () => {
  it("accepts valid search request", () => {
    const result = SearchRequestSchema.safeParse({
      query: "find me",
    });
    expect(result.success).toBe(true);
  });

  it("accepts with optional limit and strips public namespace", () => {
    const result = SearchRequestSchema.safeParse({
      query: "find me",
      limit: 10,
      namespace: "my-namespace",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty("namespace");
    }
  });

  it("rejects missing query", () => {
    const result = SearchRequestSchema.safeParse({
      limit: 10,
    });
    expect(result.success).toBe(false);
  });

  it("rejects empty query", () => {
    const result = SearchRequestSchema.safeParse({
      query: "",
    });
    expect(result.success).toBe(false);
  });

  it("defaults limit to 20", () => {
    const result = SearchRequestSchema.safeParse({
      query: "find me",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.limit).toBe(20);
    }
  });

  it("rejects negative limit", () => {
    const result = SearchRequestSchema.safeParse({
      query: "find me",
      limit: -1,
    });
    expect(result.success).toBe(false);
  });

  it("rejects limit above the 100 contract cap", () => {
    const result = SearchRequestSchema.safeParse({
      query: "find me",
      limit: 101,
    });
    expect(result.success).toBe(false);
  });

  it("strips topK from the public contract", () => {
    const result = SearchRequestSchema.safeParse({
      query: "find me",
      topK: 50,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty("topK");
    }
  });

  it("accepts include/exclude filter with subject/predicate/graph lists", () => {
    const result = SearchRequestSchema.safeParse({
      query: "find me",
      filter: {
        include: { predicates: ["http://schema.org/name"] },
        exclude: { graphs: ["urn:private"] },
      },
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.filter?.include?.predicates).toEqual([
        "http://schema.org/name",
      ]);
      expect(result.data.filter?.exclude?.graphs).toEqual(["urn:private"]);
    }
  });

  it("rejects filter with non-string subject lists", () => {
    const result = SearchRequestSchema.safeParse({
      query: "find me",
      filter: { include: { subjects: [42] } },
    });
    expect(result.success).toBe(false);
  });
});

describe("SparqlRequestSchema", () => {
  it("accepts valid SPARQL request", () => {
    const result = SparqlRequestSchema.safeParse({
      query: "SELECT * WHERE { ?s ?p ?o }",
    });
    expect(result.success).toBe(true);
  });

  it("rejects missing query", () => {
    const result = SparqlRequestSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it("rejects empty query", () => {
    const result = SparqlRequestSchema.safeParse({
      query: "",
    });
    expect(result.success).toBe(false);
  });

  it("strips a public namespace field", () => {
    const result = SparqlRequestSchema.safeParse({
      query: "SELECT * WHERE { ?s ?p ?o }",
      namespace: "my-namespace",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).not.toHaveProperty("namespace");
    }
  });
});

describe("ImportRequestSchema", () => {
  it("accepts valid import request", () => {
    const result = ImportRequestSchema.safeParse({
      data: "some rdf data",
    });
    expect(result.success).toBe(true);
  });

  it("defaults contentType to text/turtle", () => {
    const result = ImportRequestSchema.safeParse({
      data: "some rdf data",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.contentType).toBe("text/turtle");
    }
  });

  it("rejects missing data", () => {
    const result = ImportRequestSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  it("rejects empty data", () => {
    const result = ImportRequestSchema.safeParse({
      data: "",
    });
    expect(result.success).toBe(false);
  });

  it("accepts with explicit contentType", () => {
    const result = ImportRequestSchema.safeParse({
      data: "[{}, {}, {}]",
      contentType: "application/json",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.contentType).toBe("application/json");
    }
  });
});

describe("ApiKeyCreateRequestSchema", () => {
  it("accepts valid API key creation request", () => {
    const result = ApiKeyCreateRequestSchema.safeParse({
      namespace: "my-namespace",
    });
    expect(result.success).toBe(true);
  });

  it("accepts with optional worldId and name", () => {
    const result = ApiKeyCreateRequestSchema.safeParse({
      namespace: "my-namespace",
      worldId: WORLD_ID,
      name: "My Key",
    });
    expect(result.success).toBe(true);
  });

  it("rejects missing namespace", () => {
    const result = ApiKeyCreateRequestSchema.safeParse({
      name: "My Key",
    });
    expect(result.success).toBe(false);
  });

  it("rejects empty namespace", () => {
    const result = ApiKeyCreateRequestSchema.safeParse({
      namespace: "",
    });
    expect(result.success).toBe(false);
  });
});

describe("worldIdParam", () => {
  it("valid WORLD_ID parses", () => {
    expect(worldIdParam.safeParse({ worldId: WORLD_ID }).success).toBe(true);
  });
  it("slug `my-world` fails", () => {
    expect(worldIdParam.safeParse({ worldId: "my-world" }).success).toBe(false);
  });
  it("legacy UUIDv4 `w_00000000-0000-4000-8000-000000000001` fails", () => {
    expect(
      worldIdParam.safeParse({
        worldId: "w_00000000-0000-4000-8000-000000000001",
      }).success,
    ).toBe(false);
  });
  it("uppercase ULID fails", () => {
    expect(
      worldIdParam.safeParse({ worldId: "w_01JBZ3K9X7C4M2Q8R5T6V0W1YZ" })
        .success,
    ).toBe(false);
  });
  it("excluded letter, timestamp overflow, and short length fail", () => {
    for (const worldId of [
      "w_01jbz3k9x7c4m2q8r5t6v0w1yu",
      "w_81jbz3k9x7c4m2q8r5t6v0w1yz",
      "w_01jbz3k9x7c4m2q8r5t6v0w1y",
    ]) {
      expect(worldIdParam.safeParse({ worldId }).success).toBe(false);
    }
  });
  it("minted IDs match the pattern", () => {
    for (let i = 0; i < 100; i++) {
      expect(newWorldId()).toMatch(WORLD_ID_PATTERN);
    }
  });
  it("bare UUID `00000000-0000-4000-8000-000000000001` fails", () => {
    expect(
      worldIdParam.safeParse({
        worldId: "00000000-0000-4000-8000-000000000001",
      }).success,
    ).toBe(false);
  });
});

describe("WorldResourceSchema", () => {
  it("accepts valid world resource", () => {
    const result = WorldResourceSchema.safeParse({
      id: WORLD_ID,
      displayName: "My World",
      state: "active",
      storage: "d1",
      embeddingModel: "tfjs-universal-sentence-encoder",
      embeddingStatus: "unconfigured",
      provenance: false,
      shacl: true,
      chunkSize: 1000,
      topK: 20,
      minScore: 0.0,
      createTime: "2026-01-01T00:00:00.000Z",
      updateTime: "2026-01-01T00:00:00.000Z",
    });
    expect(result.success).toBe(true);
  });

  it("accepts with optional deleteTime and expireTime", () => {
    const result = WorldResourceSchema.safeParse({
      id: WORLD_ID,
      displayName: "My World",
      state: "deleted",
      storage: "d1",
      embeddingModel: "tfjs-universal-sentence-encoder",
      embeddingStatus: "unconfigured",
      provenance: false,
      shacl: true,
      chunkSize: 1000,
      topK: 20,
      minScore: 0.0,
      createTime: "2026-01-01T00:00:00.000Z",
      updateTime: "2026-01-01T00:00:00.000Z",
      deleteTime: "2026-01-15T00:00:00.000Z",
      expireTime: "2026-02-01T00:00:00.000Z",
    });
    expect(result.success).toBe(true);
  });

  it("rejects invalid storage value", () => {
    const result = WorldResourceSchema.safeParse({
      id: WORLD_ID,
      displayName: "My World",
      state: "active",
      storage: "invalid-storage",
      embeddingModel: "tfjs-universal-sentence-encoder",
      embeddingStatus: "unconfigured",
      provenance: false,
      shacl: true,
      chunkSize: 1000,
      topK: 20,
      minScore: 0.0,
      createTime: "2026-01-01T00:00:00.000Z",
      updateTime: "2026-01-01T00:00:00.000Z",
    });
    expect(result.success).toBe(false);
  });
});
