// Many calls to the agent over one connection, as virtax's init makes them for as long as a machine runs: the agent
// (Node and its bundle) inside a postgres:18 container, called from a Node HTTP/2 client, which drops a connection
// whose peer sends invalid frames. Bun's HTTP/2 server failed this every ~500 calls; the agent must pass all of them.
//
//   bun run soak:agent                                  the bundle in dist/ on this Node (CALLS=4000 by default)
//   IMAGE=ghcr.io/<you>/bp-agent:0.1.0 bun run soak:agent   the image itself: its node and its bundle

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { METHODS, decode, type Status } from "../shared/protocol.ts";
import { GuestSocket } from "../test/helpers/guest.ts";

const calls = Number(process.env["CALLS"] ?? 4000);
const root = resolve(process.argv[2] ?? ".");
const name = `bp-agent-soak-${process.pid}`;
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const dir = mkdtempSync(join(tmpdir(), "bp-soak-"));
const cleanups: (() => void)[] = [];
execFileSync("chmod", ["777", dir]);

try {
  // The service's directory as init unpacks it: the image's files, or this Node and the bundle in dist/.
  const service = mkdtempSync(join(tmpdir(), "bp-soak-svc-"));
  cleanups.push(() => rmSync(service, { recursive: true, force: true }));
  const image = process.env["IMAGE"];
  if (image) {
    const holder = docker("create", image);
    execFileSync("sh", ["-c", `docker export ${holder} | tar -x -C ${service} node bp-agent.js`]);
    docker("rm", holder);
  } else {
    execFileSync("cp", [process.execPath, join(service, "node")]);
    execFileSync("cp", [join(root, "dist", "bp-agent.js"), join(service, "bp-agent.js")]);
  }
  docker("run", "-d", "--name", name, "-e", "POSTGRES_PASSWORD=soak", "-v", `${service}:/svc:ro`, "-v", `${dir}:/run/bp-test`, "postgres:18");
  for (let tries = 0; ; tries += 1) {
    try {
      docker("exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres");
      break;
    } catch (error) {
      if (tries > 60) throw error;
      await sleep(500);
    }
  }
  docker("exec", "-d", name, "sh", "-c", "cd /svc && exec env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin ./node bp-agent.js /run/bp-test/agent.sock 2>>/run/bp-test/agent.log");
  for (let tries = 0; !existsSync(join(dir, "agent.sock")); tries += 1) {
    if (tries > 100) throw new Error(`the agent did not start: ${readFileSync(join(dir, "agent.log"), "utf8")}`);
    await sleep(100);
  }
  docker("exec", name, "chmod", "777", "/run/bp-test/agent.sock");
  const guest = new GuestSocket(join(dir, "agent.sock"));
  await guest.configure({ db: "soak", sampleMs: 200 }, "mch_soak", "started");

  const started = performance.now();
  let failed = 0;
  let first = "";
  let bytes = 0;
  for (let index = 0; index < calls; index += 1) {
    try {
      const answer = await guest.call(METHODS.status, new Uint8Array(), 5_000);
      bytes += answer.byteLength;
      if (index === 0 && !decode<Status>(answer).pg.up) throw new Error("postgres is not up");
    } catch (error) {
      failed += 1;
      first ||= `call ${index}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  const took = (performance.now() - started) / 1000;
  guest.close();
  console.log(`${image ?? "dist/bp-agent.js"}: ${calls - failed}/${calls} status calls answered over one connection in ${took.toFixed(1)} s (${(bytes / 1024 / 1024).toFixed(1)} MiB)${first ? `; first failure at ${first}` : ""}`);
  process.exitCode = failed === 0 ? 0 : 1;
} finally {
  try {
    docker("rm", "-f", name);
  } catch {}
  rmSync(dir, { recursive: true, force: true });
  for (const cleanup of cleanups) cleanup();
}
