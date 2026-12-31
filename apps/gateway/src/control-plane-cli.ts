#!/usr/bin/env node
import {
  DEFAULT_CONTROL_PLANE_HTTP_PORT,
  DEFAULT_CONTROL_PLANE_TCP_PORT,
  MegrezControlPlane,
} from "@megrez/core";

function parseArgs(argv: string[]) {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) continue;
    const eq = arg.indexOf("=");
    if (eq > 0) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        out[key] = next;
        i++;
      } else {
        out[key] = true;
      }
    }
  }
  return out;
}

async function main(): Promise<void> {
  const flags = parseArgs(process.argv.slice(2));
  const httpBind = typeof flags["http-bind"] === "string" ? flags["http-bind"] : (process.env.MEGREZ_CP_HTTP_BIND || "127.0.0.1");
  const httpPort = Number(flags["http-port"] || process.env.MEGREZ_CP_HTTP_PORT || DEFAULT_CONTROL_PLANE_HTTP_PORT);
  const tcpBind = typeof flags["tcp-bind"] === "string" ? flags["tcp-bind"] : (process.env.MEGREZ_CP_TCP_BIND || httpBind);
  const tcpPort = flags["no-tcp"]
    ? false
    : Number(flags["tcp-port"] || process.env.MEGREZ_CP_TCP_PORT || DEFAULT_CONTROL_PLANE_TCP_PORT);
  const advertiseHost =
    typeof flags.advertise === "string"
      ? flags.advertise
      : (process.env.MEGREZ_CP_ADVERTISE || (httpBind === "0.0.0.0" ? "127.0.0.1" : httpBind));
  const homeDir = typeof flags.home === "string" ? flags.home : undefined;

  const cp = new MegrezControlPlane({
    homeDir,
    httpBind,
    httpPort,
    tcpBind,
    tcpPort,
    advertiseHost,
  });

  const addrs = await cp.start();
  console.log(
    `Megrez Control Plane started (http=http://${addrs.httpAddr}${addrs.tcpAddr ? `, tcp=${addrs.tcpAddr}` : ""}, home=${cp.homeDir})`,
  );

  const shutdown = async () => {
    await cp.stop();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error("Megrez Control Plane fatal error:", err);
  process.exit(1);
});
