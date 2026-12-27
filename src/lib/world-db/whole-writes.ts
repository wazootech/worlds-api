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
 *
 * `wrote` runs after each write, also after one that failed between its batches.
 */
export function withWholeWrites(
  sdk: WorldsSdkInterface,
  inBatches: (plan: Added) => Promise<WorldsSdkInterface>,
  done: () => void,
  wrote: () => Promise<void>,
): WorldsSdkInterface {
  let running = 0;
  const twice = async <T>(write: (sdk: WorldsSdkInterface) => Promise<T>) => {
    running++;
    try {
      return await write(sdk);
    } catch (error) {
      const plan = plannedWrite(error);
      if (!plan) throw error;
      const target = await inBatches(plan);
      try {
        return await write(target);
      } catch (failure) {
        await wrote();
        throw failure;
      }
    } finally {
      if (--running === 0) done();
    }
  };
  const writes: Pick<WorldsSdkInterface, "import" | "sparql"> = {
    import: async (request) => {
      const result = await twice((target) => target.import(request));
      await wrote();
      return result;
    },
    sparql: async (request) => {
      const result = await twice((target) => target.sparql(request));
      // Only an update answers with nothing.
      if (result.kind === "void") await wrote();
      return result;
    },
  };
  return new Proxy(sdk, {
    get(target, key) {
      if (key === "import" || key === "sparql") return writes[key];
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
