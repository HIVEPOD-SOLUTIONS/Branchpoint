// The controller's flows against virtax's own fake control plane, through the real SDK and its wire.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaults, loadCredentials, type Config } from "../src/config.ts";
import { Daemon } from "../src/daemon.ts";
import { bench } from "../src/bench.ts";
import { torture } from "../src/torture.ts";
import * as ops from "../src/ops.ts";
import { APP, L, database, databases, history, hostsOf, runningWithin } from "../src/vx.ts";
import { sim, type Sim } from "./helpers/sim.ts";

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
});

beforeEach(async () => {
  ctx = ops.context(await s.fresh(), config);
});

afterAll(async () => {
  await s?.close();
  rmSync(home, { recursive: true, force: true });
});

describe("a database's life", () => {
  test("create makes a machine, a pass-mode host that wakes it, and a password", async () => {
    const made = await ops.create(ctx, "main");
    expect(made.db.name).toBe("main");
    expect(made.db.machine.phase).toBe("running");
    expect(made.db.machine.name).toBe("bp-main");
    expect(made.db.machine.args).toContain("shared_buffers=256MB");
    expect(made.db.idleAfterMs).toBe(1_000);
    expect(made.host?.hostname).toBe("main.db.test");
    expect(made.host?.mode).toBe("pass");
    expect(made.host?.wakes).toBe(true);
    expect(made.host?.to?.machine).toBe(made.db.machine.id);
    expect(loadCredentials()["main"]).toHaveLength(24);
    expect(s.agent(made.db.machine.id).calls).toContain("/branchpoint.v1.Agent/Tls");
    await expect(ops.create(ctx, "main")).rejects.toThrow(/exists already/);
    await expect(ops.create(ctx, "Main!")).rejects.toThrow(/cannot be a database's name/);
  });

  test("branch captures the parent, starts from the point and waits for the fork to be safe", async () => {
    const parent = await database(s.client, "main");
    s.agent(parent.machine.id).lsn = "0/3000148";
    const made = await ops.branch(ctx, "main", "fix-migration");
    expect(made.db.parent).toBe("main");
    expect(made.db.root).toBe("main");
    expect(made.db.from).toBe(made.point.point.id);
    expect(made.point.kind).toBe("branch");
    expect(made.point.lsn).toBe("0/3000148");
    expect(made.fork.done).toBe(true);
    expect(made.fork.rolledBack).toBe(1);
    expect(made.host?.hostname).toBe("fix-migration.db.test");
    expect(Object.keys(made.timings)).toEqual(["capture", "mark", "disk", "start", "fork-safe", "host", "commit"]);
    // Committed: the machine no longer carries the owner that was making it.
    expect(made.db.owner).toBeNull();
    // The agent was configured with the branch's own name.
    const services = s.control.state["machines"].get(made.db.machine.id)["inside"]["services"];
    expect(JSON.stringify(services)).toContain("fix-migration");
    // The point is the parent's history, and the branch needs it.
    expect((await history(s.client, "main")).map((entry) => entry.point.id)).toContain(made.point.point.id);
  });

  test("a branch of a branch keeps the family's root", async () => {
    const made = await ops.branch(ctx, "fix-migration", "fix-2", { host: false });
    expect(made.db.parent).toBe("fix-migration");
    expect(made.db.root).toBe("main");
    expect(made.host).toBeNull();
  });

  test("points: manual, pinned, and found by moment", async () => {
    const db = await database(s.client, "main");
    const first = await ops.capture(ctx, db, "manual");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const middle = Date.now();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await ops.capture(ctx, db, "manual", { pin: true });
    expect(second.history.pinned).toBe(true);
    expect((await ops.pointAt(ctx, "main", new Date(middle))).point.id).toBe(first.history.point.id);
    expect((await ops.pointAt(ctx, "main", new Date())).point.id).toBe(second.history.point.id);
    await expect(ops.pointAt(ctx, "main", new Date(0))).rejects.toThrow(/no point/);
    const unpinned = await ops.pin(ctx, second.history.point.id, false);
    expect(unpinned.pinned).toBe(false);
  });

  test("a point takes the WAL mark of its own capture, though the hook runs after the call answers", async () => {
    const db = await database(s.client, "main");
    const agent = s.agent(db.machine.id);
    agent.markDelayMs = 150;
    agent.lsn = "0/AAAA000";
    const first = await ops.capture(ctx, db, "manual");
    // Written to straight after: the next capture's hook sees the new position, and a read made before that hook
    // ran would still find the first capture's mark.
    agent.lsn = "0/BBBB000";
    const second = await ops.capture(ctx, db, "manual");
    agent.markDelayMs = 0;
    expect(first.history.lsn).toBe("0/AAAA000");
    expect(second.history.lsn).toBe("0/BBBB000");
    expect(second.markMs).toBeGreaterThanOrEqual(100);
  });

  test("restore starts the point beside the database, moves the host, and retires the old machine", async () => {
    const before = await database(s.client, "main");
    const target = await ops.pointAt(ctx, "main", new Date());
    const done = await ops.restore(ctx, "main", { point: target.point.id });
    expect(done.db.machine.id).not.toBe(before.machine.id);
    expect(done.db.machine.name).toBe("bp-main");
    expect(done.db.machine.labels?.[L.restoring]).toBeUndefined();
    expect(done.db.from).toBe(target.point.id);
    expect(done.safety?.pinned).toBe(true);
    expect(done.safety?.kind).toBe("pre-restore");
    const [host] = await hostsOf(s.client, "main");
    expect(host?.to?.machine).toBe(done.db.machine.id);
    await expect(s.client.machine.get(before.machine.id)).rejects.toThrow();
    expect((await databases(s.client)).filter((db) => db.name === "main")).toHaveLength(1);
  });

  test("hibernate and wake", async () => {
    expect((await ops.hibernate(ctx, "fix-2")).outcome).toBe("hibernated");
    expect((await database(s.client, "fix-2")).machine.phase).toBe("hibernated");
    expect((await ops.wake(ctx, "fix-2")).outcome).toBe("running");
  });

  test("remove takes the machine, its host and its points, and keeps what other branches need", async () => {
    const branch = await database(s.client, "fix-migration");
    const gone = await ops.remove(ctx, "fix-migration");
    expect(gone.branches).toEqual(["fix-2"]);
    await expect(database(s.client, "fix-migration")).rejects.toThrow(/no database/);
    expect(await hostsOf(s.client, "fix-migration")).toHaveLength(0);
    // fix-2 started from one of fix-migration's points: that point stays.
    const fix2 = await database(s.client, "fix-2");
    expect(await s.client.point.get(fix2.from as never)).toBeDefined();
    expect(branch.from).not.toBeNull();
  });

  test("the family's password goes with its last database", async () => {
    await ops.remove(ctx, "fix-2");
    expect(loadCredentials()["main"]).toBeDefined();
    await ops.remove(ctx, "main");
    expect(loadCredentials()["main"]).toBeUndefined();
    expect(await databases(s.client)).toHaveLength(0);
  });
});

describe("the daemon", () => {
  let daemon: Daemon;
  beforeEach(() => {
    daemon = new Daemon(ctx, { tickMs: 1_000, retentionEveryMs: 60_000, minAwakeMs: 0 });
  });

  test("hibernates a database with no client past its idle time, and only that one", async () => {
    const quiet = await ops.create(ctx, "quiet", { host: false });
    const busy = await ops.create(ctx, "busy", { host: false });
    Object.assign(s.agent(quiet.db.machine.id), { sessions: 0, idleForMs: 5_000 });
    Object.assign(s.agent(busy.db.machine.id), { sessions: 3, idleForMs: 0 });
    await daemon.tick();
    expect((await database(s.client, "quiet")).machine.phase).toBe("hibernated");
    expect((await database(s.client, "busy")).machine.phase).toBe("running");
    expect(daemon.metrics()).toContain('bp_hibernated{db="quiet"} 1');
    expect(daemon.metrics()).toContain('bp_client_sessions{db="busy"} 3');
  });

  test("takes a rolling point only when the WAL has moved", async () => {
    const db = await database(s.client, "busy");
    await s.client.machine.update(db.machine, { name: db.machine.name, labels: { ...db.machine.labels, [L.every]: "1ms" } });
    const agent = s.agent(db.machine.id);
    agent.lsn = "0/5000000";
    await daemon.tick();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await daemon.tick();
    const rolling = () => history(s.client, "busy").then((entries) => entries.filter((entry) => entry.kind === "rolling"));
    expect(await rolling()).toHaveLength(1);
    agent.lsn = "0/5000100";
    await new Promise((resolve) => setTimeout(resolve, 5));
    await daemon.tick();
    expect((await rolling()).map((entry) => entry.lsn)).toEqual(["0/5000000", "0/5000100"]);
  });

  test("retention lets go of rolling points past their tiers, but not pinned or needed ones", async () => {
    const db = await database(s.client, "busy");
    await s.client.machine.update(db.machine, { name: db.machine.name, labels: { ...db.machine.labels, [L.keep]: "1m,2h" } });
    const hour = 3_600_000;
    const old = async (age: number, extra: Record<string, string> = {}) =>
      s.client.machine.capture(db.machine, { labels: { [L.app]: "branchpoint", [L.db]: "busy", [L.kind]: "rolling", [L.at]: String(Date.now() - age), ...extra } });
    const kept = await old(90 * 60_000);
    const sameHour = await old(90 * 60_000 + 1_000);
    const tooOld = await old(5 * hour);
    const pinned = await old(6 * hour, { [L.pin]: "true" });
    await daemon.retain();
    const left = new Set((await history(s.client, "busy")).map((entry) => entry.point.id));
    expect(left.has(kept.id)).toBe(true);
    expect(left.has(pinned.id)).toBe(true);
    // Two in the same hour of the hourly tier: the newer one stays.
    expect(left.has(sameHour.id)).toBe(false);
    expect(left.has(tooOld.id)).toBe(false);
  });

  test("its state draws the family tree, the history and what it did", async () => {
    await daemon.tick();
    const made = await ops.branch(ctx, "busy", "busy-fix", { host: false });
    await daemon.tick();
    const state = daemon.state();
    const branch = state.databases.find((db) => db.name === "busy-fix");
    expect(branch?.parent).toBe("busy");
    expect(branch?.machine).toBe(made.db.machine.id);
    expect(branch?.fork?.rolledBack).toBe(1);
    expect(state.databases.find((db) => db.name === "busy")?.history.map((entry) => entry.id)).toContain(made.point.point.id);
    const said = state.events.map((event) => `${event.db}: ${event.text}`);
    expect(said).toContain("busy-fix: appeared: branch of busy");
    expect(said.some((line) => line.startsWith("busy-fix: fork made safe in"))).toBe(true);
    // Newest first.
    expect(state.events[0]!.at).toBeGreaterThanOrEqual(state.events.at(-1)!.at);
    await ops.remove(ctx, "busy-fix");
    await daemon.tick();
    expect(daemon.state().events[0]).toMatchObject({ db: "busy-fix", text: "removed" });
  });

  test("serves the status page, its state and metrics, read-only", async () => {
    await daemon.tick();
    const at = await daemon.serve("127.0.0.1:0");
    try {
      const base = `http://127.0.0.1:${at.port}`;
      const page = await fetch(`${base}/`);
      expect(page.headers.get("content-type")).toContain("text/html");
      const html = await page.text();
      expect(html).toContain("<title>Branchpoint</title>");
      // The page's script is JavaScript in a TypeScript template literal: one bad escape and the page is blank.
      expect(() => new Function(html.split("<script>")[1]!.split("</script>")[0]!)).not.toThrow();
      const state = (await (await fetch(`${base}/state`)).json()) as { databases: { name: string; phase: string }[] };
      expect(state.databases.map((db) => db.name).sort()).toEqual(["busy", "quiet"]);
      expect(state.databases.find((db) => db.name === "quiet")?.phase).toBe("hibernated");
      expect(await (await fetch(`${base}/metrics`)).text()).toContain("# TYPE bp_hibernated gauge");
      expect((await fetch(`${base}/state`, { method: "POST" })).status).toBe(405);
      expect((await fetch(`${base}/nothing`)).status).toBe(404);
    } finally {
      daemon.stop();
    }
  });
});

describe("the torture test", () => {
  test("forks under load from a machine of its own, and takes that machine away after", async () => {
    const made = await ops.create(ctx, "tortured", { host: false });
    const address = (await s.client.machine.net(made.db.machine, "eth0")).ip;
    const out = mkdtempSync(join(tmpdir(), "bp-torture-"));
    const before = s.execs.length;
    const report = await torture(ctx, "tortured", { forks: 2, scale: 1, clients: 3, init: true, amcheck: true, keep: false, out, load: "outside", warmUpMs: 0 });
    expect(report.clean).toBe(2);
    expect(report.options.load).toBe("outside");
    expect(report.load.where).toContain(address);

    const ran = s.execs.slice(before);
    const load = ran.find((exec) => exec.command[0] === "pgbench" && exec.command.includes("-T"))!;
    expect(load.machine).not.toBe(made.db.machine.id);
    expect(load.command).toEqual(expect.arrayContaining(["-h", address, "-c", "3"]));
    expect(load.env["PGPASSWORD"]).toBe(loadCredentials()["tortured"]);
    // pgbench -i and pg_amcheck run in the database's machines themselves.
    expect(ran.find((exec) => exec.command.includes("-i"))?.machine).toBe(made.db.machine.id);
    expect(ran.filter((exec) => exec.command[0] === "pg_amcheck")).toHaveLength(3);

    // The load machine stays up on sleep alone: its arguments are given, so the image's own ("postgres") are not added.
    const madeLoad = s.control.server.calls.find((call) => call.method === "Machine.Create" && (call.request as any)?.described?.labels?.labels?.[L.load] === "tortured");
    expect((madeLoad?.request as any)?.start?.oci?.inside?.run).toMatchObject({ command: ["sleep"], args: ["infinity"] });
    expect(await s.client.machine.list({ labels: { [L.load]: "tortured" } })).toHaveLength(0);
    expect((await databases(s.client)).map((db) => db.name)).not.toContain("tortured-t1");
    expect(readFileSync(join(out, readdirSync(out).find((file) => file.endsWith(".md"))!), "utf8")).toContain("from a machine of their own");
    rmSync(out, { recursive: true, force: true });
  }, 30_000);
});

describe("the benchmarks", () => {
  test("branch and cold-copy runs write their report, a checkpoint first", async () => {
    await ops.create(ctx, "benched", { host: false });
    const made = await database(s.client, "benched");
    const out = mkdtempSync(join(tmpdir(), "bp-bench-"));
    const done = await bench(ctx, "benched", { runs: 2, scale: 1, memoryBranches: 1, parts: ["branch", "cold"], out });
    const measures = done.rows.map((row) => row.measure);
    expect(measures).toContain("Branch: the same scan again");
    expect(measures).toContain("Cold copy: the same scan again");
    expect(done.rows.every((row) => row.values.length === 2)).toBe(true);
    expect(done.markdown).not.toContain("left out");
    expect(s.agent(made.machine.id).queries[1]).toBe("CHECKPOINT");
    // Every branch and cold copy it made is gone.
    expect((await databases(s.client)).map((db) => db.name).filter((name) => name.startsWith("bench-"))).toEqual([]);
    expect(readdirSync(out).filter((file) => file.endsWith(".md"))).toHaveLength(1);
    rmSync(out, { recursive: true, force: true });
  }, 30_000);
});

describe("cleaning up after failures", () => {
  test("a machine that does not run gives up in time, and says why", async () => {
    const stuck = {
      machine: {
        until: (_machine: unknown, _phase: string, options: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(options.signal.reason))),
        get: async () => ({ phase: "stopped", waiting: "no worker has room for 2 processors" }),
      },
    };
    const started = performance.now();
    await expect(runningWithin(stuck as never, { id: "mch_stuck", name: "bp-stuck" } as never, 50)).rejects.toThrow(
      "bp-stuck did not run within 0 s: it is stopped, no worker has room for 2 processors",
    );
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("leftovers of a half-made branch and points nothing needs are let go", async () => {
    const db = await ops.create(ctx, "leftovers", { host: false });
    const kept = await ops.branch(ctx, "leftovers", "leftovers-b", { kind: "torture", host: false });
    const orphan = await ops.capture(ctx, db.db, "torture");
    const manual = await ops.capture(ctx, db.db, "manual");
    const disk = await s.client.disk.create({ size: 1024 ** 3, labels: { [L.app]: APP, [L.db]: "leftovers-half" } }, { wait: true });

    await ops.removeLeftovers(ctx, "leftovers-half");
    expect(await s.client.disk.list({ labels: { [L.db]: "leftovers-half" } })).toHaveLength(0);
    expect(await ops.removeOrphanPoints(ctx, "leftovers", ["torture"])).toBe(1);
    const left = new Set((await history(s.client, "leftovers")).map((entry) => entry.point.id));
    expect(left.has(orphan.history.point.id)).toBe(false);
    // The point a running branch started from stays, and so do kinds not asked for.
    expect(left.has(kept.point.point.id)).toBe(true);
    expect(left.has(manual.history.point.id)).toBe(true);
    expect(disk.id).toMatch(/^dsk_/);
  });
});

describe("bp gc", () => {
  test("removes Branchpoint's leftovers, and nothing that is needed", async () => {
    const db = await ops.create(ctx, "collected", { host: false });
    const branch = await ops.branch(ctx, "collected", "collected-b", { kind: "branch", host: false });
    const orphan = await ops.capture(ctx, db.db, "torture");
    const pinned = await ops.capture(ctx, db.db, "torture", { pin: true });
    const manual = await ops.capture(ctx, db.db, "manual");
    const load = await s.client.machine.create({
      name: "bp-collected-load",
      from: await s.client.image.oci("docker.io/library/postgres:18"),
      command: ["sleep"],
      args: ["infinity"],
      labels: { [L.app]: APP, [L.load]: "collected" },
    });
    const spare = await s.client.disk.create({ size: 1024 ** 3, labels: { [L.app]: APP, [L.db]: "collected-half" } }, { wait: true });

    const looked = await ops.collectGarbage(ctx, { dryRun: true });
    expect(looked.machines.join()).toContain(load.id);
    expect(looked.points.join()).toContain(orphan.history.point.id);
    expect(looked.disks.join()).toContain(spare.id);
    await s.client.machine.get(load.id);

    const gone = await ops.collectGarbage(ctx);
    expect(gone.points.join()).not.toContain(branch.point.point.id);
    await expect(s.client.machine.get(load.id)).rejects.toThrow();
    await expect(s.client.disk.get(spare.id)).rejects.toThrow();
    const left = new Set((await history(s.client, "collected")).map((entry) => entry.point.id));
    expect(left.has(orphan.history.point.id)).toBe(false);
    for (const kept of [branch.point.point.id, pinned.history.point.id, manual.history.point.id]) expect(left.has(kept)).toBe(true);
    expect((await databases(s.client)).map((each) => each.name)).toEqual(expect.arrayContaining(["collected", "collected-b"]));
  });
});
