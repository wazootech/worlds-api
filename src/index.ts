import app from "./app";
import { fromBindings } from "./env";
import { runPurgeSweep } from "./lib/purge";
import { ensureControlPlaneSchema } from "./lib/d1-schema";
import { forgetOldCounts } from "./lib/world-storage";
import { pruneWorldUsage } from "./lib/world-usage";

export default {
  fetch: app.fetch,
  async scheduled(
    _event: unknown,
    env: unknown,
    ctx: { waitUntil: (promise: Promise<unknown>) => void },
  ) {
    const bindings = fromBindings(env as Record<string, unknown>);
    ctx.waitUntil(
      ensureControlPlaneSchema(bindings.DB)
        .then(() => pruneWorldUsage(bindings))
        .then(() => forgetOldCounts(bindings))
        .then(() => runPurgeSweep(bindings)),
    );
  },
};
