import type { Env } from "@/env";
import type { EmbeddingServiceLike } from "@/lib/embeddings/service";
import type { Added } from "@/lib/world-storage";

/** What a caller of getWorldSdk can ask for. */
export type SdkOptions = {
  /** One-shot precondition for a previewed commit. Never cache this SDK. */
  guard?: ReturnType<Env["DB"]["prepare"]>;
  forReindex?: boolean;
  /**
   * Restricts the SDK to these subjects (windowed reindex). A windowed SDK
   * is built per call and never cached.
   */
  includeSubjects?: string[];
  /** Per-call embed guard override for a windowed reindex. */
  maxUnits?: number;
  /**
   * The size of the one write this SDK is for, which has room and may take
   * several batches. Never cached.
   */
  plan?: Added;
  /** The embedder of the SDK that planned the write. */
  embedder?: EmbeddingServiceLike;
};
