// Branches and restores killed at every step, against virtax's own fake control plane: what `bp gc` makes of each,
// and `bp torture --faults` end to end.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaults, type Config } from "../src/config.ts";
import { FAULTS, faultsNamed, leftovers, type FaultReport } from "../src/faults.ts";
import * as ops from "../src/ops.ts";
import { APP, L, database, history, hostsOf, machinesOf, ownerGone, runningWithin } from "../src/vx.ts";
import { sim, type Sim } from "./helpers/sim.ts";
import { GONE, stoppedAt } from "./helpers/stop.ts";

/** A Node of 22 or later: BP_NODE, or node on the PATH. */
const node = [process.env["BP_NODE"], "node"].find((candidate): candidate is string => {
  if (!candidate) return false;
  const version = spawnSync(candidate, ["-p", "process.versions.node.split('.')[0]"], { encoding: "utf8" });
  return version.status === 0 && Number(version.stdout.trim()) >= 22;
});

let s: Sim;
let ctx: ops.Ctx;
let config: Config;
let home: string;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "bp-home-"));
  process.env["BP_HOME"] = home;
  s = await sim();
  const network = await s.client.network.create({ name: "branchpoint" });
  config = { ...defaults, network: network.id, agentService: "metrics", domain: "db.test", defaults: { ...defaults.defaults, idle: "1s", every: "off" } };
  ctx = ops.context(s.client, config);
  await ops.create(ctx, "main");
});

beforeEach(async () => {
  ctx = ops.context(await s.fresh(), config);
});

afterAll(async () => {
  await s?.close();
  rmSync(home, { recursive: true, force: true });
});

describe("the owner of what a bp makes", () => {
  test("is this process while it runs, and gone once it does not", () => {
    expect(ownerGone(ctx.owner)).toBe(false);
    expect(ownerGone(GONE)).toBe(true);
    expect(ownerGone(null)).toBe(true);
    // On another computer: taken as gone only once it is old.
    expect(ownerGone(`elsewhere.42.${Date.now().toString(36)}`)).toBe(false);
    expect(ownerGone(`elsewhere.42.${(Date.now() - 7 * 3_600_000).toString(36)}`)).toBe(true);
  });
});

describe("a branch killed at each step is all or nothing once bp gc has run", () => {
  for (const [index, step] of ops.BRANCH_STEPS.entries()) {
    const committed = step === "committed";
    test(`killed after ${step}: ${committed ? "the branch is whole" : "nothing of it is left"}`, async () => {
      const name = `kb-${index}`;
      expect(await stoppedAt(ctx, `branch:${step}`, (as) => ops.branch(as, "main", name))).toBe("stopped");
      const made = await machinesOf(s.client, name);
      if (!committed && made.length > 0) {
        // Until gc has run, the name is taken, and the error says how to free it.
        await expect(ops.branch(ctx, "main", name)).rejects.toThrow(/left half made by a `bp` that has gone: `bp gc` takes it away/);
      }
      const collected = await ops.collectGarbage(ctx);
      if (committed) {
        expect(collected.recovered).toEqual([]);
        const db = await database(s.client, name);
        expect(db.owner).toBeNull();
        expect((await hostsOf(s.client, name))[0]?.to?.machine).toBe(db.machine.id);
        await ops.remove(ctx, name);
      } else {
        if (made.length > 0) expect(collected.recovered.join("\n")).toContain(`undid the branch ${name} that ${GONE} had not committed`);
        expect(await machinesOf(s.client, name)).toHaveLength(0);
        expect(await hostsOf(s.client, name)).toHaveLength(0);
        expect(await s.client.disk.list({ labels: { [L.app]: APP, [L.db]: name } })).toHaveLength(0);
        expect((await history(s.client, "main")).filter((entry) => entry.point.labels?.[L.owner] === GONE)).toHaveLength(0);
      }
      expect(await leftovers(ctx, "main", committed ? [] : [name])).toEqual([]);
    });
  }
});

describe("a restore killed at each step is all or nothing once bp gc has run", () => {
  for (const step of ops.RESTORE_STEPS) {
    const committed = ops.RESTORE_STEPS.indexOf(step) >= ops.RESTORE_STEPS.indexOf("committed");
    test(`killed after ${step}: ${committed ? "restored, and finished by gc" : "the database as it was"}`, async () => {
      const before = await database(s.client, "main");
      const target = (await ops.capture(ctx, before, "manual")).history;
      expect(await stoppedAt(ctx, `restore:${step}`, (as) => ops.restore(as, "main", { point: target.point.id }))).toBe("stopped");
      const collected = await ops.collectGarbage(ctx);
      const now = await database(s.client, "main");
      if (committed) {
        expect(now.machine.id).not.toBe(before.machine.id);
        expect(now.from).toBe(target.point.id);
        expect(now.gen).toBe(before.gen + 1);
        expect(now.machine.name).toBe("bp-main");
        if (step !== "renamed") expect(collected.recovered.join("\n")).toContain("finished the restore of main, which had been committed");
        await expect(s.client.machine.get(before.machine.id)).rejects.toThrow();
      } else {
        expect(now.machine.id).toBe(before.machine.id);
        if (["created", "running", "fork-safe", "configured"].includes(step)) expect(collected.recovered.join("\n")).toContain(`undid the restore of main that ${GONE} had not committed`);
      }
      expect(await machinesOf(s.client, "main")).toHaveLength(1);
      expect(await s.client.machine.list({ labels: { [L.app]: APP, [L.restoring]: "main" } })).toHaveLength(0);
      expect((await hostsOf(s.client, "main"))[0]?.to?.machine).toBe(now.machine.id);
      expect(await leftovers(ctx, "main", [])).toEqual([]);
    });
  }
});

describe("a failure undoes what came before it, without gc", () => {
  test("a fork the agent could not make safe is not handed over: the branch is taken away", async () => {
    s.faults.forkErrors = ["sessions: could not terminate 4711"];
    try {
      await expect(ops.branch(ctx, "main", "unsafe")).rejects.toThrow("the fork was not made safe: sessions: could not terminate 4711");
    } finally {
      s.faults.forkErrors = [];
    }
    expect(await machinesOf(s.client, "unsafe")).toHaveLength(0);
    expect(await s.client.disk.list({ labels: { [L.app]: APP, [L.db]: "unsafe" } })).toHaveLength(0);
    expect((await history(s.client, "main")).filter((entry) => entry.point.labels?.[L.owner] === ctx.owner && entry.kind === "branch")).toHaveLength(0);
    expect(await leftovers(ctx, "main", ["unsafe"])).toEqual([]);
  });

  test("so is a restore's machine, and its point of how it was: the database stays as it was", async () => {
    const before = await database(s.client, "main");
    const target = (await ops.capture(ctx, before, "manual")).history;
    const preRestores = async () => (await history(s.client, "main")).filter((entry) => entry.kind === "pre-restore").length;
    const kept = await preRestores();
    s.faults.forkErrors = ["settings: permission denied"];
    try {
      await expect(ops.restore(ctx, "main", { point: target.point.id })).rejects.toThrow("the fork was not made safe");
    } finally {
      s.faults.forkErrors = [];
    }
    expect((await database(s.client, "main")).machine.id).toBe(before.machine.id);
    expect(await s.client.machine.list({ labels: { [L.app]: APP, [L.restoring]: "main" } })).toHaveLength(0);
    expect(await preRestores()).toBe(kept);
  });
});

describe("bp gc beside a bp that still runs", () => {
  test("leaves its half-made branch alone", async () => {
    expect(await stoppedAt(ctx, "branch:running", (as) => ops.branch(as, "main", "in-flight"), ctx.owner)).toBe("stopped");
    const collected = await ops.collectGarbage(ctx);
    expect(collected.recovered).toEqual([]);
    expect(await machinesOf(s.client, "in-flight")).toHaveLength(1);
    expect(collected.points.join()).toBe("");
    await ops.remove(ctx, "in-flight");
  });
});

describe("waiting for a machine to run", () => {
  test("gives up at once on a machine that was stopped as it started", async () => {
    const stopped = {
      machine: {
        until: (_machine: unknown, _phase: string, options: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason))),
        get: async () => ({ phase: "stopped", wanted: "stopped" }),
      },
    };
    const started = performance.now();
    await expect(runningWithin(stopped as never, { id: "mch_stopped", name: "bp-stopped" } as never, 60_000)).rejects.toThrow(
      "bp-stopped will not run: it was stopped while it started (it is stopped)",
    );
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("bp torture --faults", () => {
  test("names faults one by one or by kind", () => {
    expect(faultsNamed(["power-cut", "crash-restore:committed"])).toEqual(["crash-restore:committed", "power-cut"]);
    expect(faultsNamed(["crash-branch"])).toHaveLength(ops.BRANCH_STEPS.length + 1);
    expect(() => faultsNamed(["meteor"])).toThrow(/no fault is named meteor/);
  });

});

// The long scenarios run on Node, as bp does (scripts/scenarios.ts): each makes hundreds of calls, and under Bun one
// connection stalls once 64 KiB of answers have come over it. Built and run once, for the tests below.
let scenarios: { work: string; found: Record<string, any> } | null = null;
function onNode(): Record<string, any> {
  if (scenarios) return scenarios.found;
  const work = mkdtempSync(join(tmpdir(), "bp-scenarios-"));
  const built = spawnSync(process.execPath, ["build", "scripts/scenarios.ts", "--target=node", "--outfile", join(work, "scenarios.js")], { encoding: "utf8" });
  if (built.status !== 0) throw new Error(`scripts/scenarios.ts did not build: ${built.stderr}`);
  const ran = spawnSync(node!, [join(work, "scenarios.js"), work], { encoding: "utf8", timeout: 240_000 });
  if (ran.status !== 0) throw new Error(`the scenarios failed (${ran.status ?? ran.signal}): ${`${ran.stderr}`.slice(-4_000)}`);
  scenarios = { work, found: JSON.parse(ran.stdout) as Record<string, any> };
  return scenarios.found;
}

describe.skipIf(!node)("on Node, against the fake cluster", () => {
  afterAll(() => {
    if (scenarios) rmSync(scenarios.work, { recursive: true, force: true });
  });

  test("bp torture --faults runs every fault once under load, and every round is all or nothing and sound", () => {
    const { report, loadMachines } = onNode()["faults"] as { report: FaultReport; loadMachines: number };
    expect(report.rounds.filter((round) => !round.ok).map((round) => `${round.fault} (${round.ran}): ${round.problems.join("; ")}`)).toEqual([]);
    expect(report.sound).toBe(FAULTS.length);
    const at = (fault: string) => report.rounds.find((round) => round.fault === fault)!;
    expect(at("crash-branch:host").outcome).toBe("nothing");
    expect(at("crash-branch:committed").outcome).toBe("all");
    expect(at("crash-restore:configured").outcome).toBe("nothing");
    expect(at("crash-restore:cut-over").outcome).toBe("all");
    expect(at("power-cut").recoveryMs).not.toBeNull();
    expect(report.rounds.filter((round) => round.amcheck !== null)).toHaveLength(Math.floor(FAULTS.length / 5));
    expect(report.parent).toEqual({ invariant: true, amcheck: true });
    // The load machine went with the run.
    expect(loadMachines).toBe(0);
    const reports = join(scenarios!.work, "out");
    const markdown = readFileSync(join(reports, readdirSync(reports).find((file) => file.startsWith("faults-") && file.endsWith(".md"))!), "utf8");
    expect(markdown).toContain(`${FAULTS.length} all or nothing and sound, 0 not`);
    expect(markdown).toContain("crash-restore:committed: finished the restore of tortured, which had been committed");
  }, 240_000);

  test("bp bench --only density starts many branches from one point, a few at a time, and takes them all away after", () => {
    const { rows, branchesLeft, pointsLeft } = onNode()["density"] as { rows: { measure: string; values: number[]; note?: string }[]; branchesLeft: number; pointsLeft: number };
    const row = (measure: string) => rows.find((each) => each.measure.startsWith(measure));
    expect(row("Density: branches of a")?.values).toEqual([12]);
    expect(row("Density: branches of a")?.measure).toContain("4 at a time");
    expect(row("Density: branches of a")?.note).toContain("of 12 asked");
    expect(row("Density: each, from asking to safe to use")?.values).toHaveLength(12);
    expect(row("Density: worker memory added per branch, after each read")?.note).toContain("12 of 12 answered the scan");
    expect(branchesLeft).toBe(0);
    expect(pointsLeft).toBe(0);
  }, 240_000);

  test("bp init with a new domain moves every database: hosts made again under the new name, the new certificate given", () => {
    const moved = onNode()["domain"] as {
      said: string[];
      hosts: Record<string, { hostname: string; to: string | null; wakes: boolean }[]>;
      machines: Record<string, string>;
      tlsAdded: number[];
      sleepingAfter: string;
      againSaid: string[];
    };
    expect(moved.said).toContain("moving: reached at moving.db2.test (was moving.db.test)");
    expect(moved.said).toContain("sleeping: certificate for *.db2.test (woken for it, and asleep again)");
    expect(moved.hosts["moving"]).toEqual([{ hostname: "moving.db2.test", to: moved.machines["moving"]!, wakes: true }]);
    expect(moved.hosts["sleeping"]).toEqual([{ hostname: "sleeping.db2.test", to: moved.machines["sleeping"]!, wakes: true }]);
    // A database made without a host gets the certificate, and no host.
    expect(moved.hosts["hostless"]).toEqual([]);
    expect(moved.tlsAdded).toEqual([1, 1, 1]);
    expect(moved.sleepingAfter).toBe("hibernated");
    // Once there, a second move makes no host again.
    expect(moved.againSaid.filter((line) => line.includes("reached at"))).toEqual([]);
  }, 240_000);
});
