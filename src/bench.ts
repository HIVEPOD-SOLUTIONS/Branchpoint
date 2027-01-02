// `bp bench`: the numbers for the README, each the median and p95 of several runs.
//
//   branch   capture → a branch whose Postgres is safe to use, and its first queries
//   cold     the same, from a copy of the same point's disk booted fresh: what storage-only branching gives,
//            with crash recovery and an empty buffer cache
//   memory   what a branch adds to its worker's memory, idle and after writing
//   density  many branches of one database started from one point on one worker: how many, how fast, and what
//            they add to its memory and to the storage pool (not run unless asked for)
//   restore  point-in-time restore of the database, and the cut-over within it
//   wake     hibernate, wake, and a connection to a hibernated database (through `bp proxy`, and through the
//            database's --wakes host when psql 17+ and a domain are at hand)
//   clean    forks verified clean, from the newest `bp torture` report

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import pg from "pg";
import type { NetworkId, OciMachine, PointId } from "virtax";
import type { ProbeResult } from "../shared/protocol.ts";
import { vmmMemory } from "./hostmem.ts";
import { branch, capture, password, remove, removeLeftovers, removeOrphanPoints, removePoint, restore, waitForPostgres, type Ctx } from "./ops.ts";
import { proxy } from "./proxy.ts";
import { markdownTable, ms, summarize } from "./stats.ts";
import { hasPgbench, pgbenchInit, type TortureReport } from "./torture.ts";
import { formatSize } from "./units.ts";
import { APP, L, NET, copyBootDisk, database, machineName, runningWithin, toHistory, type Database } from "./vx.ts";

export const PARTS = ["branch", "cold", "memory", "density", "restore", "wake", "clean"] as const;
export type Part = (typeof PARTS)[number];
/** What `bp bench` measures unless told: density starts many machines, and runs only when asked for. */
export const DEFAULT_PARTS: Part[] = PARTS.filter((part) => part !== "density");

export interface BenchOptions {
  runs: number;
  scale: number;
  memoryBranches: number;
  /** How many branches the density part starts, and how many at a time. */
  densityBranches?: number;
  densityAtOnce?: number;
  parts: Part[];
  out: string;
}

/** `work` over `items`, at most `limit` at a time; each answer in the place of its item. */
async function mapLimit<T, R>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const answers: R[] = new Array(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const index = next++;
      answers[index] = await work(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return answers;
}

interface Row {
  measure: string;
  values: number[];
  unit: "ms" | "bytes" | "count";
  note?: string;
}

const LOOKUP = "SELECT abalance FROM pgbench_accounts WHERE aid = 4242";
const SCAN = "SELECT sum(abalance) FROM pgbench_accounts";

export async function bench(ctx: Ctx, name: string, options: BenchOptions): Promise<{ rows: Row[]; markdown: string; file: string }> {
  const rows: Row[] = [];
  const add = (measure: string, values: number[], unit: Row["unit"] = "ms", note?: string) => rows.push({ measure, values, unit, ...(note ? { note } : {}) });
  let parent = await database(ctx.client, name);
  const want = (part: Part) => options.parts.includes(part);
  // One run that fails is told of, cleaned up after and left out; the rest go on, and the report is written whatever.
  const failures: string[] = [];
  const attempt = async (what: string, work: () => Promise<void>, cleanup: () => Promise<unknown> = async () => {}) => {
    try {
      await work();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(`${what}: ${message}`);
      ctx.log(`${what} failed, left out: ${message}`);
      await cleanup().catch(() => {});
    }
  };

  if (!(await hasPgbench(ctx, parent))) {
    ctx.log(`pgbench -i -s ${options.scale}`);
    await pgbenchInit(ctx, parent, options.scale);
  }
  // A checkpoint first, as a database that has run a while has had one: a cold copy then has little WAL to replay and
  // starts with an empty buffer cache. Taken soon after pgbench -i without one, a cold copy replays the whole load and
  // fills its cache doing so, which is not what a copy of a running database meets.
  await ctx.agent.query(parent.machine, `CHECKPOINT`);
  // pgbench_accounts into shared_buffers: a sequential scan of a large table goes through a small ring and would not.
  await ctx.agent.query(parent.machine, `CREATE EXTENSION IF NOT EXISTS pg_prewarm; SELECT pg_prewarm('pgbench_accounts'); SELECT pg_prewarm('pgbench_accounts_pkey')`);
  const parentScan = await ctx.agent.probe(parent.machine, SCAN);
  ctx.log(`parent: full scan ${ms(parentScan.executionMs)}, ${parentScan.sharedHit} buffers hit, ${parentScan.sharedRead} read`);

  if (want("branch")) {
    const total: number[] = [], captureMs: number[] = [], lookup: number[] = [], scan: number[] = [], reads: number[] = [], again: number[] = [];
    for (let run = 1; run <= options.runs; run += 1) await attempt(`branch ${run}`, async () => {
      const made = await branch(ctx, name, `bench-b${run}`, { kind: "bench", host: false, idle: "off", every: "off" });
      const first = await ctx.agent.probe(made.db.machine, LOOKUP);
      const whole = await ctx.agent.probe(made.db.machine, SCAN);
      // The first scan touches each page of the shared memory for the first time; the second one shows the cache as
      // the branch keeps it.
      const second = await ctx.agent.probe(made.db.machine, SCAN);
      total.push(made.total);
      captureMs.push(made.timings["capture"] ?? Number.NaN);
      lookup.push(first.executionMs);
      scan.push(whole.executionMs);
      reads.push(whole.sharedRead);
      again.push(second.executionMs);
      ctx.log(`branch ${run}: ${ms(made.total)} to safe, first lookup ${ms(first.executionMs)}, scan ${ms(whole.executionMs)} (${whole.sharedRead} reads, ${whole.sharedHit} hits), again ${ms(second.executionMs)}`);
      await remove(ctx, made.db.name);
    }, () => removeLeftovers(ctx, `bench-b${run}`).then(() => removeOrphanPoints(ctx, name, ["bench"])));
    add("Branch: capture → safe to use", total);
    add("Branch: capture call (parent keeps running)", captureMs);
    add("Branch: first query (index lookup)", lookup);
    add("Branch: full scan of pgbench_accounts", scan);
    add("Branch: buffers read from disk during the scan", reads, "count");
    add("Branch: the same scan again", again);
  }

  if (want("cold")) {
    const total: number[] = [], lookup: number[] = [], scan: number[] = [], reads: number[] = [], again: number[] = [];
    for (let run = 1; run <= options.runs; run += 1) await attempt(`cold ${run}`, async () => {
      const started = performance.now();
      const { history: point } = await capture(ctx, parent, "bench");
      const cold = await coldCopy(ctx, parent, point.point.id, `bench-c${run}`);
      await waitForPostgres(ctx, cold.machine);
      const first = await ctx.agent.probe(cold.machine, LOOKUP);
      total.push(performance.now() - started);
      const whole = await ctx.agent.probe(cold.machine, SCAN);
      const second = await ctx.agent.probe(cold.machine, SCAN);
      lookup.push(first.executionMs);
      scan.push(whole.executionMs);
      reads.push(whole.sharedRead);
      again.push(second.executionMs);
      ctx.log(`cold ${run}: ${ms(total.at(-1)!)} to first answer, first lookup ${ms(first.executionMs)}, scan ${ms(whole.executionMs)} (${whole.sharedRead} reads, ${whole.sharedHit} hits), again ${ms(second.executionMs)}`);
      await remove(ctx, cold.name);
      await removePoint(ctx, point.point);
    }, () => removeLeftovers(ctx, `bench-c${run}`).then(() => removeOrphanPoints(ctx, name, ["bench"])));
    add("Cold copy: capture → first answer (boot + WAL recovery)", total);
    add("Cold copy: first query (index lookup)", lookup);
    add("Cold copy: full scan of pgbench_accounts", scan);
    add("Cold copy: buffers read from disk during the scan", reads, "count");
    add("Cold copy: the same scan again", again);
  }

  if (want("memory")) {
    const worker = parent.machine.on;
    const inUse = async () => (await ctx.client.node.get(worker)).memoryInUse ?? Number.NaN;
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10_000));
    await settle();
    const before = await inUse();
    const made: Database[] = [];
    for (let index = 1; index <= options.memoryBranches; index += 1) {
      made.push((await branch(ctx, name, `bench-m${index}`, { kind: "bench", host: false, idle: "off", every: "off" })).db);
    }
    await settle();
    const idle = await inUse();
    const pss = made.map((db) => vmmMemory(db.machine.id)?.pss ?? Number.NaN);
    const privateIdle = made.map((db) => vmmMemory(db.machine.id)?.privateDirty ?? Number.NaN);
    for (const db of made) {
      await ctx.client.machine.exec(db.machine, ["pgbench", "-h", "127.0.0.1", "-U", "postgres", "-n", "-c", "2", "-T", "10", "postgres"], { timeout: 60 });
    }
    await settle();
    const written = await inUse();
    const privateWritten = made.map((db) => vmmMemory(db.machine.id)?.privateDirty ?? Number.NaN);
    const k = options.memoryBranches;
    add("Memory: worker memory added per branch, idle", [(idle - before) / k], "bytes", `${k} branches of a ${formatSize(parent.machine.memory)} machine`);
    add("Memory: worker memory added per branch, after 10 s of pgbench", [(written - before) / k], "bytes");
    if (pss.some(Number.isFinite)) {
      add("Memory: VMM Pss per branch (host /proc)", pss, "bytes");
      add("Memory: VMM private dirty per branch, idle", privateIdle, "bytes");
      add("Memory: VMM private dirty per branch, after writes", privateWritten, "bytes");
    }
    for (const db of made) await remove(ctx, db.name);
  }

  if (want("density")) {
    // Branches started from one point share its memory copy-on-write: how many fit on one worker, and what each adds.
    const wanted = options.densityBranches ?? 20;
    const atOnce = options.densityAtOnce ?? 8;
    const worker = parent.machine.on;
    const inUse = async () => (await ctx.client.node.get(worker)).memoryInUse ?? Number.NaN;
    const pool = async () => ctx.client.cluster.pool().then((each) => each.volumes.reduce((sum, volume) => sum + volume.used, 0), () => Number.NaN);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 10_000));
    await settle();
    const before = { memory: await inUse(), pool: await pool() };
    const point = (await capture(ctx, parent, "bench")).history;
    const made: Database[] = [];
    const safe: number[] = [];
    const refused: string[] = [];
    const started = performance.now();
    // Started `atOnce` at a time; the first that fails ends the starting: it is as many as the worker takes.
    await mapLimit(Array.from({ length: wanted }, (_, index) => index + 1), atOnce, async (index) => {
      if (refused.length > 0) return;
      try {
        const done = await branch(ctx, name, `bench-d${index}`, { point: point.point.id, host: false, idle: "off", every: "off" });
        made.push(done.db);
        safe.push(done.total);
      } catch (error) {
        refused.push(`bench-d${index}: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    const startedAll = performance.now() - started;
    ctx.log(`density: ${made.length} of ${wanted} branches running${refused.length ? `; then ${refused[0]}` : ""}`);
    await settle();
    const idle = { memory: await inUse(), pool: await pool() };
    // Each reads every page of pgbench_accounts: from the parent's buffers, which stay shared while they are only read.
    const scanned = await mapLimit(made, atOnce, (db) => ctx.agent.query(db.machine, SCAN, { timeoutMs: 120_000 }).then(() => true, () => false));
    await settle();
    const read = await inUse();
    const k = Math.max(made.length, 1);
    add(`Density: branches of a ${formatSize(parent.machine.memory)} database from one point, ${atOnce} at a time`, [made.length], "count", refused.length ? `of ${wanted} asked; then ${refused[0]}` : `of ${wanted} asked, on a worker with ${formatSize((await ctx.client.node.get(worker)).memoryTotal)}`);
    add("Density: all of them started and safe (wall clock)", [startedAll]);
    add("Density: each, from asking to safe to use", safe);
    add("Density: worker memory added per branch, idle", [(idle.memory - before.memory) / k], "bytes", `${formatSize(idle.memory - before.memory)} for all ${made.length}`);
    add("Density: worker memory added per branch, after each read all of pgbench_accounts", [(read - before.memory) / k], "bytes", `${scanned.filter(Boolean).length} of ${made.length} answered the scan`);
    add("Density: storage pool added per branch", [(idle.pool - before.pool) / k], "bytes");
    await mapLimit(made, atOnce, (db) => remove(ctx, db.name).catch((error: unknown) => ctx.log(`${db.name} stays: ${String(error)}`)));
    await removePoint(ctx, point.point).catch(() => {});
  }

  if (want("restore")) {
    const total: number[] = [], cutOver: number[] = [];
    const target = await capture(ctx, parent, "manual", { pin: true });
    for (let run = 1; run <= options.runs; run += 1) await attempt(`restore ${run}`, async () => {
      const done = await restore(ctx, name, { point: target.history.point.id });
      total.push(done.total);
      cutOver.push(done.timings["cut-over"] ?? Number.NaN);
      ctx.log(`restore ${run}: ${ms(done.total)} (cut-over ${ms(done.timings["cut-over"] ?? Number.NaN)})`);
      if (done.safety) await removePoint(ctx, done.safety.point);
    });
    await removePoint(ctx, target.history.point);
    parent = await database(ctx.client, name);
    add("Restore: point → database back, host switched", total);
    add("Restore: cut-over (host pointed at the restored machine)", cutOver);
  }

  if (want("wake")) {
    const asleep: number[] = [], awake: number[] = [], hibernating: number[] = [], waking: number[] = [], ingress: number[] = [];
    const server = proxy(ctx, name, { host: "127.0.0.1", port: 0 });
    await new Promise((resolve) => server.once("listening", resolve));
    const port = (server.address() as AddressInfo).port;
    const secret = password(parent);
    const ask = async () => {
      const started = performance.now();
      const client = new pg.Client({ host: "127.0.0.1", port, user: "postgres", password: secret, database: "postgres", ssl: false });
      await client.connect();
      await client.query("SELECT 1");
      const took = performance.now() - started;
      await client.end();
      return took;
    };
    const host = ctx.config.domain ? `${name}.${ctx.config.domain}` : null;
    const psql = host && psqlMajor() >= 17 ? "psql" : null;
    try {
      for (let run = 1; run <= options.runs; run += 1) await attempt(`wake ${run}`, async () => {
        awake.push(await ask());
        parent = await database(ctx.client, name);
        let started = performance.now();
        await ctx.client.machine.hibernate(parent.machine, { wait: true });
        hibernating.push(performance.now() - started);
        asleep.push(await ask());
        await ctx.client.machine.hibernate(parent.machine, { wait: true });
        started = performance.now();
        await ctx.client.machine.wake(parent.machine, { wait: true });
        waking.push(performance.now() - started);
        if (psql && host) {
          await ctx.client.machine.hibernate(parent.machine, { wait: true });
          started = performance.now();
          execFileSync(psql, [`host=${host} port=443 user=postgres dbname=postgres sslmode=require sslnegotiation=direct`, "-Atc", "SELECT 1"], { env: { ...process.env, PGPASSWORD: secret ?? "" }, stdio: "ignore" });
          ingress.push(performance.now() - started);
        }
        ctx.log(`wake ${run}: connect awake ${ms(awake.at(-1)!)}, asleep ${ms(asleep.at(-1)!)}, wake ${ms(waking.at(-1)!)}`);
      }, async () => {
        const now = await database(ctx.client, name);
        if (now.machine.phase === "hibernated") await ctx.client.machine.wake(now.machine, { wait: true });
      });
    } finally {
      server.close();
    }
    add("Hibernate (API, until hibernated)", hibernating);
    add("Wake (API, until running)", waking);
    add("Connect + SELECT 1, database awake (bp proxy)", awake);
    add("Connect + SELECT 1, database hibernated (bp proxy wakes it)", asleep);
    if (ingress.length) add("Connect + SELECT 1, database hibernated (--wakes host, direct TLS)", ingress);
  }

  if (want("clean")) {
    const report = newestTorture(options.out);
    if (report) add("Forks verified clean under load (torture)", [report.clean], "count", `${report.clean} of ${report.forks.length} forks, ${report.options.clients} pgbench clients, scale ${report.options.scale}`);
  }

  const startedAt = new Date().toISOString().replace(/[:.]/g, "-");
  const markdown = benchMarkdown(name, parent, rows, parentScan, failures);
  mkdirSync(options.out, { recursive: true });
  const file = join(options.out, `bench-${startedAt}`);
  writeFileSync(`${file}.json`, `${JSON.stringify({ db: name, options, rows, parentScan, failures }, null, 2)}\n`);
  writeFileSync(`${file}.md`, markdown);
  return { rows, markdown, file: `${file}.md` };
}

/** A machine booted fresh from a copy of the point's disk, without its memory: Postgres starts as after a crash. */
async function coldCopy(ctx: Ctx, parent: Database, pointId: string, name: string): Promise<Database> {
  const { client, config } = ctx;
  const point = toHistory(await client.point.get(pointId as PointId))!;
  const disk = await copyBootDisk(client, point.point, `${machineName(name)}-boot`, { [L.app]: APP, [L.db]: name, [L.owner]: ctx.owner });
  const source = parent.machine;
  let machine = await client.machine.create({
    name: machineName(name),
    from: await client.image.oci(disk),
    cpus: source.cpus,
    memory: source.memory,
    args: [...source.args],
    env: source.env,
    services: [{ service: config.agentService, config: { db: name } }],
    devices: [client.machine.device.net({ name: NET, network: config.network as NetworkId })],
    labels: { [L.app]: APP, [L.db]: name, [L.root]: parent.root, [L.made]: String(Date.now()), [L.idle]: "off", [L.every]: "off" },
  });
  machine = await runningWithin(client, machine);
  return database(client, name);
}

function psqlMajor(): number {
  try {
    return Number(/(\d+)/.exec(execFileSync("psql", ["--version"], { encoding: "utf8" }))?.[1] ?? 0);
  } catch {
    return 0;
  }
}

function newestTorture(dir: string): TortureReport | null {
  if (!existsSync(dir)) return null;
  const newest = readdirSync(dir).filter((file) => /^torture-.*\.json$/.test(file)).sort().at(-1);
  return newest ? (JSON.parse(readFileSync(join(dir, newest), "utf8")) as TortureReport) : null;
}

function benchMarkdown(name: string, parent: Database, rows: Row[], parentScan: ProbeResult, failures: string[]): string {
  const show = (row: Row, value: number) => (row.unit === "ms" ? ms(value) : row.unit === "bytes" ? formatSize(value) : Number.isFinite(value) ? String(Math.round(value)) : "-");
  return [
    `# Branchpoint benchmarks: ${name}`,
    "",
    `Machine: ${parent.machine.cpus} vCPU, ${formatSize(parent.machine.memory)}, on ${parent.machine.on}. Parent's full scan: ${ms(parentScan.executionMs)}, ${parentScan.sharedHit} buffers hit, ${parentScan.sharedRead} read.`,
    "",
    markdownTable(
      ["Measure", "Median", "p95", "n", "Note"],
      rows.map((row) => {
        const summary = summarize(row.values);
        return [row.measure, show(row, summary.median), show(row, summary.p95), summary.n, row.note ?? ""];
      }),
    ),
    "",
    ...(failures.length ? ["Runs left out because they failed:", "", ...failures.map((failure) => `- ${failure}`), ""] : []),
  ].join("\n");
}
