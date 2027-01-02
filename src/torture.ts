// `bp torture`: fork a database many times while pgbench writes to it, and prove every fork sound.
//
// Two checks for every branch, one logical and one physical:
//
//   - pgbench's TPC-B-like transaction adds the same delta to one account, one teller and one branch, and logs it in
//     pgbench_history, all in one transaction. In any state Postgres can be in, the four sums are equal. A fork that
//     caught a transaction half done, or lost a page, breaks the equality.
//   - pg_amcheck reads every heap page and every B-tree index page, and with --heapallindexed checks that every live
//     tuple has its index entries. Postgres 18 turns data checksums on at initdb, so every page read is also checked
//     against its checksum.
//
// Then a write and a commit in the branch: a fork that kept a lock or waits on a standby would hang there.
//
// The load comes, unless told otherwise, from a machine of its own on Branchpoint's network, as application servers
// reach a database. In each fork its sessions talk to a client that answers no more, and the agent ends every one:
// what they had not committed is rolled back there.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { NetworkId, OciMachine, Process } from "virtax";
import { branch, password, remove, removeLeftovers, removeOrphanPoints, type Ctx, type Timings } from "./ops.ts";
import { markdownTable, ms, summarize } from "./stats.ts";
import { APP, L, NET, baseDisk, database, machineName, runningWithin, type Database } from "./vx.ts";

/** Where pgbench runs: in a machine of its own, over the network, or in the database's own machine, on loopback. */
export type LoadPlace = "outside" | "inside";

export interface TortureOptions {
  forks: number;
  scale: number;
  clients: number;
  init: boolean;
  amcheck: boolean;
  keep: boolean;
  out: string;
  load: LoadPlace;
  /** How long the load runs before the first fork; 5 s unless given. */
  warmUpMs?: number;
  /** pgbench's transactions a second, all clients together (-R); as fast as it goes unless given. */
  rate?: number;
}

export interface Invariant {
  accounts: string;
  tellers: string;
  branches: string;
  history: string;
  ok: boolean;
}

export interface ForkCheck {
  index: number;
  branch: string;
  point: string;
  lsn: string | null;
  timings: Timings;
  totalMs: number;
  heldStillMs: number | null;
  sessionsEnded: number;
  rolledBack: number;
  forkSafeMs: number;
  invariant: Invariant;
  amcheck: { ok: boolean; code: number; output: string } | null;
  writable: boolean;
  /** The invariant was computed: the fork was looked at, whatever came of it. */
  checked: boolean;
  ok: boolean;
  error?: string;
}

export interface TortureReport {
  db: string;
  startedAt: string;
  finishedAt: string;
  options: Omit<TortureOptions, "out" | "warmUpMs" | "rate">;
  forks: ForkCheck[];
  parent: { invariant: Invariant; amcheck: { ok: boolean; code: number; output: string } | null };
  load: { where: string; output: string };
  clean: number;
  /** Forks that were checked and failed a check: the invariant, pg_amcheck, or a write and a commit. */
  corrupt: number;
  /** Forks that could not be checked: something failed before the invariant was computed (see their errors). */
  unchecked: number;
}

const decoder = new TextDecoder();

const INVARIANT = `SELECT (SELECT sum(abalance) FROM pgbench_accounts)::text AS accounts,
                          (SELECT sum(tbalance) FROM pgbench_tellers)::text AS tellers,
                          (SELECT sum(bbalance) FROM pgbench_branches)::text AS branches,
                          (SELECT coalesce(sum(delta), 0) FROM pgbench_history)::text AS history`;

export async function invariant(ctx: Ctx, db: Database): Promise<Invariant> {
  const { rows } = await ctx.agent.query(db.machine, INVARIANT, { timeoutMs: 120_000 });
  const row = rows[0] as { accounts: string; tellers: string; branches: string; history: string };
  return { ...row, ok: row.accounts === row.tellers && row.tellers === row.branches && row.branches === row.history };
}

export async function amcheck(ctx: Ctx, db: Database): Promise<{ ok: boolean; code: number; output: string }> {
  const ran = await ctx.client.machine.exec(db.machine, ["pg_amcheck", "-h", "127.0.0.1", "-U", "postgres", "--all", "--install-missing", "--heapallindexed", "-j", "2"], { timeout: 900 });
  const output = `${decoder.decode(ran.output)}${decoder.decode(ran.errors)}`.trim();
  return { ok: ran.code === 0, code: ran.code, output: output.slice(-4_000) };
}

export async function pgbenchInit(ctx: Ctx, db: Database, scale: number): Promise<void> {
  const ran = await ctx.client.machine.exec(db.machine, ["pgbench", "-i", "-s", String(scale), "-q", "-h", "127.0.0.1", "-U", "postgres", "postgres"], { timeout: 1_800 });
  if (ran.code !== 0) throw new Error(`pgbench -i failed: ${decoder.decode(ran.errors)}`);
}

export async function hasPgbench(ctx: Ctx, db: Database): Promise<boolean> {
  const { rows } = await ctx.agent.query(db.machine, `SELECT to_regclass('public.pgbench_accounts') IS NOT NULL AS made`);
  return (rows[0] as { made: boolean }).made;
}

export interface Load {
  where: string;
  output: () => string;
  /** Points the load at the database's machine as it is now, and starts it again if it has stopped: after a restore
   * (a new machine, a new address) or a power cut its clients are gone, and pgbench with them. */
  ensure: (db: Database) => Promise<void>;
  stop: () => Promise<void>;
}

const pgbench = (host: string, clients: number, rate?: number) => [
  "pgbench", "-h", host, "-U", "postgres", "-n", "-c", String(clients), "-j", String(Math.min(clients, 4)), "-T", "86400", "-P", "10",
  ...(rate ? ["-R", String(rate)] : []),
  "postgres",
];

function collect(process: Process, into: { text: string }): void {
  void (async () => {
    for await (const chunk of process.output) into.text += decoder.decode(chunk);
  })().catch(() => {});
  void (async () => {
    for await (const chunk of process.errors) into.text += decoder.decode(chunk);
  })().catch(() => {});
}

/** pgbench reads nothing: its input is closed at once. */
async function spawnLoad(ctx: Ctx, machine: OciMachine | Database["machine"], command: string[], env: Record<string, string> = {}): Promise<Process> {
  const process = await ctx.client.machine.spawn(machine, command, { env });
  await process.end().catch(() => {});
  return process;
}

async function stopProcess(process: Process): Promise<void> {
  await process.signal("INT").catch(() => {});
  await Promise.race([process.exit.catch(() => {}), new Promise((resolve) => setTimeout(resolve, 10_000))]);
}

/** A pgbench run that can be started again elsewhere: where it runs and where it connects come from `place`. */
function restartable(ctx: Ctx, db: Database, where: string, place: (db: Database) => Promise<{ machine: OciMachine | Database["machine"]; command: string[]; env?: Record<string, string> }>): Promise<Load> {
  const log = { text: "" };
  let target = "";
  let running: { process: Process; exited: boolean } | null = null;
  const start = async (now: Database) => {
    const { machine, command, env } = await place(now);
    const process = await spawnLoad(ctx, machine, command, env);
    const started = { process, exited: false };
    void process.exit.then(() => (started.exited = true), () => (started.exited = true));
    collect(process, log);
    running = started;
    target = now.machine.id;
  };
  const load: Load = {
    where,
    output: () => log.text,
    ensure: async (now) => {
      if (running && !running.exited && target === now.machine.id) return;
      if (running && !running.exited) await stopProcess(running.process);
      await start(now);
    },
    stop: async () => {
      if (running && !running.exited) await stopProcess(running.process);
    },
  };
  return start(db).then(() => load);
}

/** pgbench inside the database's machine, on loopback. A fork carries a copy of the pgbench process too, and virtax's
 * init may stop it before the agent's hook runs: its sessions are then gone, rolled back by Postgres itself. */
function loadInside(ctx: Ctx, db: Database, clients: number, rate?: number): Promise<Load> {
  return restartable(ctx, db, "inside the database's machine", async (now) => ({ machine: now.machine, command: pgbench("127.0.0.1", clients, rate) }));
}

/** pgbench in a machine of its own on Branchpoint's network, reaching the database at its address with its password. */
async function loadOutside(ctx: Ctx, db: Database, clients: number, rate?: number): Promise<Load> {
  const { client, config } = ctx;
  const secret = password(db);
  if (!secret) throw new Error(`there is no password for ${db.root} on this computer: run torture where the database was made, or with --load inside`);
  const name = `${machineName(db.name)}-load`;
  const retire = async (machine: OciMachine | { id: OciMachine["id"] }) => {
    await client.machine.stop(machine.id, { force: true, wait: true }).catch(() => {});
    await client.machine.remove(machine.id, { disks: "all" }).catch(() => {});
  };
  // One left by a run that was cut short.
  for (const old of await client.machine.list({ labels: { [L.app]: APP, [L.load]: db.name } })) await retire(old);

  // Owned by this run, so a `bp gc` beside it leaves the load alone; once this run has gone, gc takes it.
  const labels = { [L.app]: APP, [L.load]: db.name, [L.owner]: ctx.owner };
  const disk = await client.disk.copy(await baseDisk(client, config.image), { name: `${name}-boot`, labels }, { wait: true });
  let machine = (await client.machine.create({
    name,
    from: await client.image.oci(disk),
    cpus: 2,
    // The arguments too: a machine keeps its image's own unless given others, and postgres:18's would make this
    // `sleep infinity postgres`, which sleep refuses, and the machine stops at once.
    command: ["sleep"],
    args: ["infinity"],
    devices: [client.machine.device.net({ name: NET, network: config.network as NetworkId })],
    labels,
  })) as OciMachine;
  machine = await runningWithin(client, machine);
  const now = await client.machine.get(machine);
  if (now.phase !== "running") {
    await retire(machine);
    const ended = now.kind === "oci" && now.ended ? ("code" in now.ended ? `its command ended with code ${now.ended.code}` : `its command ended on ${now.ended.signal}`) : `it is ${now.phase}`;
    throw new Error(`the load machine did not stay up: ${ended}`);
  }
  const address = async (of: Database) => (await client.machine.net(of.machine, NET)).ip;
  const load = await restartable(ctx, db, `from a machine of their own, over the network to ${await address(db)}`, async (to) => ({
    machine,
    command: pgbench(await address(to), clients, rate),
    env: { PGPASSWORD: secret },
  }));
  return { ...load, stop: async () => {
    await load.stop();
    await retire(machine);
  } };
}

/** The pgbench load a torture run writes with. */
export function startLoad(ctx: Ctx, db: Database, place: LoadPlace, clients: number, rate?: number): Promise<Load> {
  return place === "inside" ? loadInside(ctx, db, clients, rate) : loadOutside(ctx, db, clients, rate);
}

export async function torture(ctx: Ctx, name: string, options: TortureOptions, onFork: (check: ForkCheck) => void = () => {}): Promise<TortureReport> {
  const parent = await database(ctx.client, name);
  const startedAt = new Date();
  const orphans = await removeOrphanPoints(ctx, name, ["torture"]);
  if (orphans > 0) ctx.log(`let go of ${orphans} point${orphans === 1 ? "" : "s"} an earlier run left`);
  if (options.init || !(await hasPgbench(ctx, parent))) {
    ctx.log(`pgbench -i -s ${options.scale}`);
    await pgbenchInit(ctx, parent, options.scale);
  }

  const load = await startLoad(ctx, parent, options.load, options.clients, options.rate);
  ctx.log(`${options.clients} pgbench clients running ${load.where}`);
  await new Promise((resolve) => setTimeout(resolve, options.warmUpMs ?? 5_000));

  const forks: ForkCheck[] = [];
  try {
    for (let index = 1; index <= options.forks; index += 1) {
      const child = `${name}-t${index}`.slice(0, 40);
      const asked = new Date(Date.now() - 50);
      const check: ForkCheck = {
        index, branch: child, point: "", lsn: null, timings: {}, totalMs: 0, heldStillMs: null, sessionsEnded: 0, rolledBack: 0, forkSafeMs: 0,
        invariant: { accounts: "", tellers: "", branches: "", history: "", ok: false }, amcheck: null, writable: false, checked: false, ok: false,
      };
      try {
        const made = await branch(ctx, name, child, { kind: "torture", host: false, idle: "off", every: "off" });
        Object.assign(check, {
          point: made.point.point.id,
          lsn: made.point.lsn,
          timings: made.timings,
          totalMs: made.total,
          sessionsEnded: made.fork.ended.length,
          rolledBack: made.fork.rolledBack,
          forkSafeMs: made.fork.tookMs,
        });
        check.heldStillMs = await ctx.agent.stalls(parent.machine, asked).then((stalls) => stalls.maxGapMs, () => null);
        check.invariant = await invariant(ctx, made.db);
        check.checked = true;
        if (options.amcheck) check.amcheck = await amcheck(ctx, made.db);
        await ctx.agent.query(made.db.machine, `CREATE TABLE bp_torture_probe (x int); INSERT INTO bp_torture_probe VALUES (1); DROP TABLE bp_torture_probe`, { timeoutMs: 10_000 });
        check.writable = true;
        check.ok = check.invariant.ok && (check.amcheck?.ok ?? true) && check.writable;
        if (!options.keep) await remove(ctx, child);
      } catch (error) {
        check.error = error instanceof Error ? error.message : String(error);
        check.ok = false;
        // What the failed fork left would take the next one's room: its branch, its disk, its point.
        if (!options.keep) {
          await removeLeftovers(ctx, child);
          await removeOrphanPoints(ctx, name, ["torture"]);
        }
      }
      forks.push(check);
      onFork(check);
    }
  } finally {
    await load.stop();
  }

  ctx.log("checking the parent once the load has stopped");
  const settled = await database(ctx.client, name);
  const report: TortureReport = {
    db: name,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    options: { forks: options.forks, scale: options.scale, clients: options.clients, init: options.init, amcheck: options.amcheck, keep: options.keep, load: options.load },
    forks,
    parent: { invariant: await invariant(ctx, settled), amcheck: options.amcheck ? await amcheck(ctx, settled) : null },
    load: { where: load.where, output: load.output().slice(-8_000) },
    clean: forks.filter((check) => check.ok).length,
    corrupt: forks.filter((check) => check.checked && !check.ok).length,
    unchecked: forks.filter((check) => !check.checked).length,
  };
  mkdirSync(options.out, { recursive: true });
  const stamp = startedAt.toISOString().replace(/[:.]/g, "-");
  writeFileSync(join(options.out, `torture-${stamp}.json`), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(options.out, `torture-${stamp}.md`), tortureMarkdown(report));
  return report;
}

export function tortureMarkdown(report: TortureReport): string {
  const forks = report.forks.filter((check) => !check.error);
  const row = (label: string, values: number[]) => {
    const summary = summarize(values);
    return [label, ms(summary.median), ms(summary.p95), ms(summary.max), summary.n];
  };
  const amchecked = report.forks.filter((check) => check.amcheck).length;
  return [
    `# Fork torture: ${report.db}`,
    "",
    `**${report.forks.length} forks under pgbench load (${report.options.clients} clients ${report.load.where ?? ""}, scale ${report.options.scale}): ${report.clean} clean, ${report.corrupt} not${report.unchecked ? `, ${report.unchecked} could not be checked` : ""}.**`,
    "",
    `- Transactions in flight at the capture, rolled back in the fork: median ${summarize(forks.map((check) => check.rolledBack)).median} per fork; forks that had at least one: ${forks.filter((check) => check.rolledBack > 0).length} of ${forks.length}.`,
    `- Logical invariant (Σ accounts = Σ tellers = Σ branches = Σ history) held in ${report.forks.filter((check) => check.invariant.ok).length} of ${report.forks.length} forks.`,
    `- pg_amcheck --heapallindexed (with data checksums) clean in ${report.forks.filter((check) => check.amcheck?.ok).length} of ${amchecked} forks.`,
    `- Every fork took a write and a commit: ${report.forks.filter((check) => check.writable).length} of ${report.forks.length}.`,
    `- Parent after the load: invariant ${report.parent.invariant.ok ? "held" : "BROKEN"}, amcheck ${report.parent.amcheck ? (report.parent.amcheck.ok ? "clean" : "FAILED") : "not run"}.`,
    "",
    markdownTable(["Measure", "Median", "p95", "Max", "n"], [
      row("Capture call", forks.map((check) => check.timings["capture"] ?? Number.NaN)),
      row("Parent held still (agent's ticker gap)", forks.map((check) => check.heldStillMs ?? Number.NaN)),
      row("Branch disk copy", forks.map((check) => check.timings["disk"] ?? Number.NaN)),
      row("Branch machine running", forks.map((check) => check.timings["start"] ?? Number.NaN)),
      row("Fork made safe (agent hook)", forks.map((check) => check.forkSafeMs)),
      row("Capture → branch safe to use", forks.map((check) => check.totalMs)),
    ]),
    "",
    `Inherited sessions the agent ended per fork: median ${summarize(forks.map((check) => check.sessionsEnded)).median} (the clients, and the agent's own connection from before the fork).`,
    "",
    ...(report.corrupt ? ["Forks that failed a check:", "", ...report.forks.filter((check) => check.checked && !check.ok).map((check) => `- fork ${check.index} (${check.branch}): ${check.error ?? JSON.stringify({ invariant: check.invariant, amcheck: check.amcheck?.output })}`), ""] : []),
    ...(report.unchecked ? ["Forks that could not be checked:", "", ...report.forks.filter((check) => !check.checked).map((check) => `- fork ${check.index} (${check.branch}): ${check.error ?? "?"}`), ""] : []),
    "",
  ].join("\n");
}
