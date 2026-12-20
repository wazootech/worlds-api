// Cross-platform launcher for `wrangler dev`.
//
// Local development brings its own resources: put your own values in a
// gitignored .dev.vars (copy .dev.vars.example), or export them in your shell.
// Wrangler only maps process environment variables into the Worker's local
// bindings when CLOUDFLARE_INCLUDE_PROCESS_ENV is set and no .dev.vars file is
// present (Cloudflare's documented behavior for local development without a
// vars file), so set it here for every platform instead of relying on shell
// syntax that differs between POSIX shells and cmd.exe.
//
// Wrangler's bin entry is launched through `process.execPath` rather than a
// shell: on Windows the `wrangler` shim is a .cmd file, and Node cannot spawn a
// .cmd without a shell, while passing arguments through a shell concatenates
// them unescaped.
import { localOptions } from "./local-options.mjs";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const wranglerBin = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "node_modules",
  "wrangler",
  "bin",
  "wrangler.js",
);

if (!existsSync(wranglerBin)) {
  console.error(`Cannot find the Wrangler entry point at ${wranglerBin}.`);
  console.error("Run `pnpm install` in this checkout and try again.");
  process.exit(1);
}

let args = process.argv.slice(2);
if (args.includes("--local")) {
  try {
    if (process.env.WAZOO_ENV) throw new Error("Unset WAZOO_ENV for --local");
    const { ip, port, url } = localOptions(args);
    console.warn(
      `WARNING: --local allows tokenless reads and writes to namespace local at ${url.origin}. Do not proxy or forward this port.`,
    );
    args = [
      "--local",
      "--config",
      "wrangler.local.toml",
      "--ip",
      ip,
      "--port",
      port,
      "--define",
      `LOCAL_ORIGIN:${JSON.stringify(url.origin)}`,
    ];
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

const child = spawn(process.execPath, [wranglerBin, "dev", ...args], {
  stdio: "inherit",
  env: { ...process.env, CLOUDFLARE_INCLUDE_PROCESS_ENV: "true" },
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
  } else {
    process.exit(code ?? 0);
  }
});
