// Long scenarios against virtax's own fake control plane, with the simulated agent, on Node: the fault run end to end,
// density, and the move to a new domain. test/faults.test.ts builds and runs it: each makes hundreds of calls, and under
// Bun one connection stalls once 64 KiB of answers have come over it, which is why bp runs on Node too.
//
//   node dist/scenarios.js <work dir> [faults] [density] [domain]
//
// It prints what each found as one JSON object on stdout, and the fault run's rounds on stderr.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { connect } from "virtax";
import { bench } from "../src/bench.ts";
import { defaults, type Config } from "../src/config.ts";
import { FAULTS, faultTorture, type FaultReport } from "../src/faults.ts";
import * as ops from "../src/ops.ts";
import { L, database, databases, history, hostsOf } from "../src/vx.ts";
import { simControl } from "../test/helpers/sim.ts";
import { inProcessRunner } from "../test/helpers/stop.ts";

const [work, ...asked] = process.argv.slice(2);
if (!work) throw new Error("usage: scenarios.js <work dir> [faults] [density] [domain]");
const want = (scenario: string) => asked.length === 0 || asked.includes(scenario);
process.env["BP_HOME"] = join(work, "home");
mkdirSync(process.env["BP_HOME"], { recursive: true });

// An address of its own, so it runs beside a test's fake on 127.0.0.1.
const address = "127.0.0.7";
const { control, agent } = await simControl({ address });
const client = await connect({ endpoint: address });
const network = await client.network.create({ name: "branchpoint" });
const config: Config = { ...defaults, network: network.id, agentService: "metrics", domain: "db.test", defaults: { ...defaults.defaults, idle: "1s", every: "off" } };
const ctx = ops.context(client, config);
const found: Record<string, unknown> = {};

if (want("faults")) {
  await ops.create(ctx, "tortured");
  const report: FaultReport = await faultTorture(
    ctx,
    "tortured",
    { rounds: FAULTS.length, faults: [...FAULTS], amcheckEvery: 5, scale: 1, clients: 2, init: true, load: "outside", out: join(work, "out"), warmUpMs: 0 },
    inProcessRunner(ctx),
    (round) => process.stderr.write(`round ${round.index}: ${round.ok ? "sound" : "NOT SOUND"} ${round.fault} ${round.outcome} ${round.ran} ${round.problems.join("; ")}\n`),
  );
  found["faults"] = { report, loadMachines: (await client.machine.list({ labels: { [L.load]: "tortured" } })).length };
  await ops.remove(ctx, "tortured");
}

if (want("density")) {
  await ops.create(ctx, "dense", { host: false });
  const done = await bench(ctx, "dense", { runs: 1, scale: 1, memoryBranches: 1, densityBranches: 12, densityAtOnce: 4, parts: ["density"], out: join(work, "out") });
  found["density"] = {
    rows: done.rows,
    branchesLeft: (await databases(client)).filter((db) => db.name.startsWith("bench-d")).length,
    pointsLeft: (await history(client, "dense")).filter((entry) => entry.kind === "bench").length,
  };
  await ops.remove(ctx, "dense");
}

if (want("domain")) {
  const awake = await ops.create(ctx, "moving");
  const asleep = await ops.create(ctx, "sleeping");
  const hostless = await ops.create(ctx, "hostless", { host: false });
  await ops.hibernate(ctx, "sleeping");
  const tlsCalls = (machine: string) => agent(machine).calls.filter((call) => call.endsWith("/Tls")).length;
  const before = [awake, asleep, hostless].map((made) => tlsCalls(made.db.machine.id));
  const moved = ops.context(client, { ...config, domain: "db2.test" });
  const said = await ops.moveDomain(moved);
  const host = async (name: string) => (await hostsOf(client, name)).map((each) => ({ hostname: each.hostname, to: each.to?.machine ?? null, wakes: each.wakes }));
  found["domain"] = {
    said,
    hosts: { moving: await host("moving"), sleeping: await host("sleeping"), hostless: await host("hostless") },
    machines: { moving: awake.db.machine.id, sleeping: asleep.db.machine.id },
    tlsAdded: [awake, asleep, hostless].map((made, index) => tlsCalls(made.db.machine.id) - before[index]!),
    sleepingAfter: (await database(client, "sleeping")).machine.phase,
    againSaid: await ops.moveDomain(moved),
  };
}

process.stdout.write(`${JSON.stringify(found)}\n`);
await client.close();
await control.close();
// The operations the fault run stopped at a step never end: they would keep Node running.
process.exit(0);
