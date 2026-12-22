import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { rowWriteBudget } from "@/lib/write-budget";

// A namespace whose plan never reached worlds-api has no budget of its own.
it.each(["wrangler.toml", "wrangler.preview.toml"])(
  "%s sets a default budget wherever it sets WAZOO_ENV",
  (file) => {
    const toml = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    const budgets = [
      ...toml.matchAll(/^NAMESPACE_DAILY_ROW_WRITE_BUDGET = "(.+)"$/gm),
    ].map(([, value]) =>
      rowWriteBudget({ NAMESPACE_DAILY_ROW_WRITE_BUDGET: value } as never),
    );
    const environments = toml.match(/^WAZOO_ENV = /gm);
    expect(budgets).toEqual(environments?.map(() => 50_000));
  },
);
