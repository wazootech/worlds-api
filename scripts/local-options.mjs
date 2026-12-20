import { isIP } from "node:net";
import { parseArgs } from "node:util";

/** localOptions validates the bind endpoint before starting Wrangler. */
export function localOptions(args) {
  const { values } = parseArgs({
    args,
    options: {
      local: { type: "boolean" },
      ip: { type: "string", default: "127.0.0.1" },
      port: { type: "string", default: "8787" },
    },
  });
  const ip = values.ip === "localhost" ? "127.0.0.1" : values.ip;
  const version = isIP(ip);
  if (!version || ip.includes("%"))
    throw new Error("Expected an IP address or localhost");
  if (!/^[1-9][0-9]{0,4}$/.test(values.port) || Number(values.port) > 65535) {
    throw new Error("Expected a port between 1 and 65535");
  }
  const hostname = version === 6 ? `[${ip}]` : ip;
  const url = new URL(`http://${hostname}:${values.port}`);
  if (!(version === 4 && ip.startsWith("127.")) && url.hostname !== "[::1]") {
    throw new Error("--local requires a loopback address");
  }
  return { ip, port: values.port, url };
}
