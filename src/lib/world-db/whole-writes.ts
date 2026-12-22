import type { WorldsSdkInterface } from "@wazootech/worlds-sdk";
import { plannedWrite, type Added } from "@/lib/world-storage";

type Embedder = { embed(texts: string[]): Promise<number[][]> };

/** Keeps the vectors of a write until it is done, so that a second run is free. */
export function rememberVectors<T extends Embedder>(service: T) {
  const known = new Map<string, number[]>();
  return {
    service: {
      ...service,
      embed: async (texts: string[]) => {
        const missing = [...new Set(texts.filter((text) => !known.has(text)))];
        const vectors = missing.length ? await service.embed(missing) : [];
        const fresh = new Map(missing.map((text, i) => [text, vectors[i]!]));
        for (const [text, vector] of fresh) known.set(text, vector);
        return texts.map((text) => fresh.get(text) ?? known.get(text)!);
      },
    } as T,
    forget: () => known.clear(),
  };
}

/**
 * withWholeWrites runs a write again with an SDK from `inBatches` when it turned
 * out to have room but to be too large for one D1 batch. The first run knew its
 * whole size and wrote nothing, so a write over a limit changes nothing.
 */
export function withWholeWrites(
  sdk: WorldsSdkInterface,
  inBatches: (plan: Added) => Promise<WorldsSdkInterface>,
  done: () => void,
): WorldsSdkInterface {
  let running = 0;
  const twice = async <T>(write: (sdk: WorldsSdkInterface) => Promise<T>) => {
    running++;
    try {
      return await write(sdk);
    } catch (error) {
      const plan = plannedWrite(error);
      if (!plan) throw error;
      return await write(await inBatches(plan));
    } finally {
      if (--running === 0) done();
    }
  };
  const writes: Pick<WorldsSdkInterface, "import" | "sparql"> = {
    import: (request) => twice((target) => target.import(request)),
    sparql: (request) => twice((target) => target.sparql(request)),
  };
  return new Proxy(sdk, {
    get(target, key) {
      if (key === "import" || key === "sparql") return writes[key];
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
