// `bp torture --faults`: break branches and restores on purpose while pgbench writes, and prove each is all or nothing
// whatever happens to it, and that the database comes through sound.
//
// Each round does one thing to the database, with one fault in it:
//
//   crash-branch:<step>    `bp branch`, killed with SIGKILL just after <step> (BP_CRASH_AT), or at a random moment
//   crash-restore:<step>   `bp restore`, the same
//   stop-branch            the branch's machine stopped by force as soon as it exists, while `bp branch` goes on
//   stop-restore           the restore's new machine, the same
//   power-cut              the database's machine stopped by force under load and started again
//
// Then `bp gc`, as an operator would run it after a crash, and the checks:
//
//   - The outcome is one of the two allowed: nothing (no branch; the database as it was) or all of it (the branch whole
//     and sound; the database restored). For a kill at a known step it is the one the commit says: nothing before it,
//     all of it after.
//   - Nothing is left behind: no machine, disk or point of a `bp` that has gone, no restore machine, one machine with
//     the database's name, and every host of it at that machine.
//   - The database answers, pgbench's invariant holds in it, and it takes a write; pg_amcheck every few rounds and at
//     the end.
//   - A restore is wholly one state or the other: a mark written before its target point and one written after show
//     which, and that they agree with the machine the database is on.
//   - A commit acknowledged just before a power cut is there after it.

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BRANCH_STEPS, RESTORE_STEPS, branch, capture, collectGarbage, remove, removePoint, restore, waitForPostgres, type Ctx } from "./ops.ts";
import { markdownTable, ms, summarize } from "./stats.ts";
import { amcheck, hasPgbench, invariant, pgbenchInit, startLoad, type LoadPlace } from "./torture.ts";
import { formatSize } from "./units.ts";
import { APP, L, database, history, machinesOf, neededPoints, ownerGone, type Database } from "./vx.ts";

export const FAULTS = [
  ...BRANCH_STEPS.map((step) => `crash-branch:${step}`),
  "crash-branch:random",
  ...RESTORE_STEPS.map((step) => `crash-restore:${step}`),
  "crash-restore:random",
  "stop-branch",
  "stop-restore",
  "power-cut",
] as const;
export type Fault = (typeof FAULTS)[number];

/** The faults named by a list of faults and kinds of fault (`crash-branch` is every crash of a branch). */
export function faultsNamed(names: readonly string[]): Fault[] {
  const chosen = new Set<Fault>();
  for (const name of names) {
    const found = FAULTS.filter((fault) => fault === name || fault.split(":")[0] === name);
    if (found.length === 0) throw new Error(`no fault is named ${name}: they are ${[...new Set(FAULTS.map((fault) => fault.split(":")[0]))].join(", ")}, or one of ${FAULTS.join(", ")}`);
    for (const fault of found) chosen.add(fault);
  }
  return FAULTS.filter((fault) => chosen.has(fault));
}

/** Nothing of the operation (no branch; the database as before), or all of it (the branch; the database restored). */
export type Outcome = "nothing" | "all";

export type Op = { kind: "branch"; parent: string; name: string } | { kind: "restore"; name: string; point: string };

export interface Ran {
  how: "killed" | "finished" | "failed";
  ms: number;
  /** What it wrote to stderr, the end of it: not stdout, which has a connection string and its password. */
  said: string;
}

/** Runs `bp branch` or `bp restore` as a process of its own, killed with SIGKILL at a step or after a while. */
export interface Runner {
  run(op: Op, crashAt: string | null, killAfterMs: number | null): Promise<Ran>;
}

/** This `bp` again (the same Node, the same script), with BP_CRASH_AT for a kill at a step. */
export function processRunner(): Runner {
  return {
    run: (op, crashAt, killAfterMs) =>
      new Promise((resolve) => {
        const args = op.kind === "branch" ? ["branch", op.parent, op.name] : ["restore", op.name, "--point", op.point];
        const started = performance.now();
        const { BP_CRASH_AT: _inherited, ...env } = process.env;
        const child = spawn(process.execPath, [process.argv[1]!, ...args], { env: { ...env, ...(crashAt ? { BP_CRASH_AT: crashAt } : {}) }, stdio: ["ignore", "ignore", "pipe"] });
        let said = "";
        child.stderr.on("data", (chunk: Buffer) => (said = (said + chunk.toString()).slice(-2_000)));
        const timer = killAfterMs === null ? null : setTimeout(() => child.kill("SIGKILL"), killAfterMs);
        const done = (how: Ran["how"]) => {
          if (timer) clearTimeout(timer);
          resolve({ how, ms: performance.now() - started, said: said.trim() });
        };
        child.on("error", (error) => {
          said += String(error);
          done("failed");
        });
        child.on("exit", (code, signal) => done(signal === "SIGKILL" ? "killed" : code === 0 ? "finished" : "failed"));
      }),
  };
}

export interface FaultOptions {
  rounds: number;
  /** Cycled through, one a round. */
  faults: readonly Fault[];
  /** pg_amcheck on the database every this many rounds (and at the end); 0 for never. */
  amcheckEvery: number;
  scale: number;
  clients: number;
  init: boolean;
  load: LoadPlace;
  rate?: number;
  out: string;
  warmUpMs?: number;
}

export interface FaultRound {
  index: number;
  fault: Fault;
  /** What the commit says the outcome must be; "either" for a kill at a random moment, or a stop that may come late. */
  expected: Outcome | "either";
  outcome: Outcome | null;
  /** How the operation ended: killed at a step, finished, failed (and why). */
  ran: string;
  opMs: number;
  /** What `bp gc` did after it. */
  recovered: string[];
  /** What was there after `bp gc` that should not have been. */
  leftovers: string[];
  invariant: boolean;
  writable: boolean;
  amcheck: boolean | null;
  /** Power cuts: from the cut until Postgres answered again, after its crash recovery. */
  recoveryMs: number | null;
  notes: string[];
  problems: string[];
  ok: boolean;
}

export interface FaultReport {
  db: string;
  startedAt: string;
  finishedAt: string;
  options: Omit<FaultOptions, "out" | "warmUpMs">;
  rounds: FaultRound[];
  load: { where: string; output: string };
  parent: { invariant: boolean; amcheck: boolean | null };
  pool: { before: number | null; after: number | null };
  sound: number;
  unsound: number;
}

const MARKS = "bp_fault_marks";

async function mark(ctx: Ctx, db: Database, round: number, what: string): Promise<void> {
  await ctx.agent.query(db.machine, `INSERT INTO ${MARKS} (round, what) VALUES ($1, $2)`, { params: [round, what], timeoutMs: 10_000 });
}

async function marks(ctx: Ctx, db: Database, round: number): Promise<string[]> {
  const { rows } = await ctx.agent.query(db.machine, `SELECT what FROM ${MARKS} WHERE round = $1 ORDER BY what`, { params: [round], timeoutMs: 10_000 });
  return rows.map((row) => String((row as { what: string }).what));
}

async function writable(ctx: Ctx, db: Database): Promise<boolean> {
  return ctx.agent
    .query(db.machine, `CREATE TABLE bp_fault_probe (x int); INSERT INTO bp_fault_probe VALUES (1); DROP TABLE bp_fault_probe`, { timeoutMs: 10_000 })
    .then(() => true, () => false);
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function poolUsed(ctx: Ctx): Promise<number | null> {
  return ctx.client.cluster.pool().then((pool) => pool.volumes.reduce((sum, volume) => sum + volume.used, 0), () => null);
}

/** What should not be there once `bp gc` has run: anything of a `bp` that has gone, a restore's machine, a second
 * machine with the database's name, a host not at its machine, branches that were to be gone, disks and points that
 * nothing uses. */
export async function leftovers(ctx: Ctx, name: string, gone: readonly string[]): Promise<string[]> {
  const { client } = ctx;
  const found: string[] = [];
  const machines = await client.machine.list({ labels: { [L.app]: APP } });
  const named = machines.filter((machine) => machine.labels?.[L.db] === name);
  if (named.length !== 1) found.push(`${named.length} machines carry ${name}'s name`);
  for (const machine of machines) {
    const labels = machine.labels ?? {};
    if (labels[L.load]) continue;
    if (labels[L.restoring]) found.push(`the restore machine ${machine.id} is still there`);
    if (labels[L.owner] && ownerGone(labels[L.owner])) found.push(`${machine.id} still carries ${labels[L.owner]}, which has gone`);
    const of = labels[L.db];
    if (of && gone.includes(of)) found.push(`the branch ${of} (${machine.id}) is still there`);
  }
  const now = await database(client, name).catch(() => null);
  for (const host of await client.host.list({ labels: { [L.app]: APP } })) {
    const of = host.labels?.[L.db];
    if (of === name && now && host.to?.machine !== now.machine.id) found.push(`the host ${host.hostname} is at ${host.to?.machine ?? "nothing"}, not at ${now.machine.id}`);
    if (of && gone.includes(of)) found.push(`the host ${host.hostname} of ${of} is still there`);
  }
  for (const disk of await client.disk.list({ labels: { [L.app]: APP }, unused: true })) {
    if (disk.frozen || disk.labels?.[L.base] !== undefined || disk.labels?.[L.load] !== undefined || !ownerGone(disk.labels?.[L.owner])) continue;
    found.push(`the disk ${disk.id} (${disk.name ?? "no name"}) is used by nothing`);
  }
  const needed = await neededPoints(client);
  for (const entry of await history(client, name)) {
    if (!["branch", "torture"].includes(entry.kind) || entry.pinned || needed.has(entry.point.id) || !ownerGone(entry.point.labels?.[L.owner])) continue;
    found.push(`the point ${entry.point.id} (${entry.kind}) is needed by nothing`);
  }
  return found;
}

/** A branch that came through whole: running, committed, made safe without an error, sound, and taking a write. */
async function soundBranch(ctx: Ctx, db: Database): Promise<string[]> {
  const problems: string[] = [];
  if (db.machine.phase !== "running") return [`the branch is ${db.machine.phase}`];
  if (db.owner) problems.push("the branch still carries an owner");
  const status = await ctx.agent.status(db.machine, 5_000).catch(() => null);
  if (!status?.fork?.done || status.fork.machine !== db.machine.id) problems.push("the branch's fork was not made safe");
  else if (status.fork.errors.length > 0) problems.push(`making the branch safe failed: ${status.fork.errors.join("; ")}`);
  const held = await invariant(ctx, db).catch(() => null);
  if (!held?.ok) problems.push(`the branch's invariant ${held ? "is broken" : "could not be read"}`);
  if (!(await writable(ctx, db))) problems.push("the branch takes no write");
  return problems;
}

/** A force stop of the first machine `find` sees, as soon as it sees it, until `settled`. */
async function stopWhenSeen(ctx: Ctx, find: () => Promise<{ id: string } | undefined>, settled: () => boolean): Promise<string | null> {
  while (!settled()) {
    const machine = await find().catch(() => undefined);
    if (machine) {
      await ctx.client.machine.stop(machine.id as never, { force: true }).catch(() => {});
      return machine.id;
    }
    await sleep(10);
  }
  return null;
}

export async function faultTorture(ctx: Ctx, name: string, options: FaultOptions, runner: Runner = processRunner(), onRound: (round: FaultRound) => void = () => {}): Promise<FaultReport> {
  const { client } = ctx;
  const startedAt = new Date();
  if (options.faults.length === 0) throw new Error("no faults to run");
  let db = await database(client, name);
  if (options.init || !(await hasPgbench(ctx, db))) {
    ctx.log(`pgbench -i -s ${options.scale}`);
    await pgbenchInit(ctx, db, options.scale);
  }
  await ctx.agent.query(db.machine, `CREATE TABLE IF NOT EXISTS ${MARKS} (round int, what text, at timestamptz DEFAULT now())`);
  await collectGarbage(ctx);
  const poolBefore = await poolUsed(ctx);

  const load = await startLoad(ctx, db, options.load, options.clients, options.rate);
  ctx.log(`${options.clients} pgbench clients running ${load.where}${options.rate ? `, ${options.rate} transactions a second` : ""}`);
  await sleep(options.warmUpMs ?? 5_000);

  const rounds: FaultRound[] = [];
  // How long an operation takes from start to end, learnt from those that ran to it (finished, or killed at the last
  // step): kills at a random moment fall within it.
  const typical = { branch: 3_000, restore: 3_000 };
  const learnt = { branch: 0, restore: 0 };
  const learn = (kind: "branch" | "restore", ranMs: number) => {
    typical[kind] = learnt[kind] === 0 ? Math.round(ranMs) : Math.round(typical[kind] * 0.7 + ranMs * 0.3);
    learnt[kind] += 1;
  };
  try {
    for (let index = 1; index <= options.rounds; index += 1) {
      const fault = options.faults[(index - 1) % options.faults.length]!;
      const round = await faultRound(ctx, name, index, fault, options, runner, typical, learn);
      rounds.push(round);
      onRound(round);
      db = await database(client, name);
      await load.ensure(db).catch((error: unknown) => ctx.log(`the load did not start again: ${message(error)}`));
    }
  } finally {
    await load.stop();
  }

  ctx.log("checking the database once the load has stopped");
  db = await database(client, name);
  const parent = { invariant: (await invariant(ctx, db).catch(() => null))?.ok ?? false, amcheck: options.amcheckEvery > 0 ? (await amcheck(ctx, db)).ok : null };
  const report: FaultReport = {
    db: name,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    options: { rounds: options.rounds, faults: options.faults, amcheckEvery: options.amcheckEvery, scale: options.scale, clients: options.clients, init: options.init, load: options.load, ...(options.rate ? { rate: options.rate } : {}) },
    rounds,
    load: { where: load.where, output: load.output().slice(-8_000) },
    parent,
    pool: { before: poolBefore, after: await poolUsed(ctx) },
    sound: rounds.filter((round) => round.ok).length,
    unsound: rounds.filter((round) => !round.ok).length,
  };
  mkdirSync(options.out, { recursive: true });
  const stamp = startedAt.toISOString().replace(/[:.]/g, "-");
  writeFileSync(join(options.out, `faults-${stamp}.json`), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(options.out, `faults-${stamp}.md`), faultMarkdown(report));
  return report;
}

async function faultRound(
  ctx: Ctx,
  name: string,
  index: number,
  fault: Fault,
  options: FaultOptions,
  runner: Runner,
  typical: { branch: number; restore: number },
  learn: (kind: "branch" | "restore", ms: number) => void,
): Promise<FaultRound> {
  const { client } = ctx;
  const [family, step] = fault.split(":") as [string, string | undefined];
  const round: FaultRound = {
    index, fault, expected: "either", outcome: null, ran: "", opMs: 0, recovered: [], leftovers: [], invariant: false, writable: false, amcheck: null,
    recoveryMs: null, notes: [], problems: [], ok: false,
  };
  const before = await database(client, name);
  const started = Date.now();
  const child = `${name}-f${index}`.slice(0, 40).replace(/-+$/, "");
  const gone: string[] = [];
  const describe = (ran: Ran) => `${ran.how}${ran.how === "failed" && ran.said ? `: ${ran.said.split("\n").at(-1)}` : ""}`;
  const killAt = (kind: "branch" | "restore") => (step === "random" ? { crashAt: null, killAfterMs: Math.round(Math.random() * typical[kind] * 1.2) } : { crashAt: `${kind}:${step}`, killAfterMs: null });
  const expectedOf = (steps: readonly string[]) => (step === "random" ? "either" : steps.indexOf(step!) < steps.indexOf("committed") ? "nothing" : "all");

  try {
    if (family === "crash-branch" || family === "stop-branch") {
      if (family === "crash-branch") {
        round.expected = expectedOf(BRANCH_STEPS);
        const { crashAt, killAfterMs } = killAt("branch");
        const ran = await runner.run({ kind: "branch", parent: name, name: child }, crashAt, killAfterMs);
        round.ran = step === "random" ? `${describe(ran)} (kill after ${ms(killAfterMs!)})` : describe(ran);
        round.opMs = ran.ms;
        if (ran.how === "finished" || step === BRANCH_STEPS.at(-1)) learn("branch", ran.ms);
        if (ran.how === "failed") round.problems.push(`bp branch failed: ${ran.said || "no word why"}`);
        if (step !== "random" && ran.how !== "killed") round.problems.push(`bp branch was not killed at ${step}`);
      } else {
        let settled = false;
        const started = performance.now();
        const work = branch(ctx, name, child).then(() => "finished", (error: unknown) => `failed: ${message(error)}`).finally(() => (settled = true));
        const stopped = await stopWhenSeen(ctx, async () => (await client.machine.list({ labels: { [L.app]: APP, [L.db]: child } }))[0], () => settled);
        const ended = await work;
        round.opMs = performance.now() - started;
        round.ran = `${stopped ? `machine stopped as it started, then bp branch ${ended}` : `bp branch ${ended} before its machine was seen`}`;
        // A stop that lands after the commit stops a whole branch: either outcome is all or nothing.
        round.expected = ended === "finished" ? "all" : "nothing";
      }
      round.recovered = flatten(await collectGarbage(ctx));
      const [whole, ...more] = await machinesOf(client, child);
      if (more.length > 0) round.problems.push(`${more.length + 1} machines carry the branch's name`);
      if (whole) {
        round.outcome = "all";
        if (family === "stop-branch" && whole.machine.phase !== "running") round.notes.push("the stop landed after the commit: a whole branch, stopped");
        else round.problems.push(...(await soundBranch(ctx, whole)));
        await remove(ctx, child).catch((error: unknown) => round.problems.push(`the branch could not be removed: ${message(error)}`));
      } else {
        round.outcome = "nothing";
      }
      gone.push(child);
    } else if (family === "crash-restore" || family === "stop-restore") {
      // Marks on either side of the target point: a restored database has the first and not the second.
      await mark(ctx, before, index, "before-target");
      const target = (await capture(ctx, before, "torture")).history;
      await mark(ctx, before, index, "after-target");
      if (family === "crash-restore") {
        round.expected = expectedOf(RESTORE_STEPS);
        const { crashAt, killAfterMs } = killAt("restore");
        const ran = await runner.run({ kind: "restore", name, point: target.point.id }, crashAt, killAfterMs);
        round.ran = step === "random" ? `${describe(ran)} (kill after ${ms(killAfterMs!)})` : describe(ran);
        round.opMs = ran.ms;
        if (ran.how === "finished" || step === RESTORE_STEPS.at(-1)) learn("restore", ran.ms);
        if (ran.how === "failed") round.problems.push(`bp restore failed: ${ran.said || "no word why"}`);
        if (step !== "random" && ran.how !== "killed") round.problems.push(`bp restore was not killed at ${step}`);
      } else {
        let settled = false;
        const started = performance.now();
        const work = restore(ctx, name, { point: target.point.id }).then(() => "finished", (error: unknown) => `failed: ${message(error)}`).finally(() => (settled = true));
        const stopped = await stopWhenSeen(ctx, async () => (await client.machine.list({ labels: { [L.app]: APP, [L.restoring]: name } }))[0], () => settled);
        const ended = await work;
        round.opMs = performance.now() - started;
        round.ran = `${stopped ? `new machine stopped as it started, then bp restore ${ended}` : `bp restore ${ended} before its machine was seen`}`;
        round.expected = ended === "finished" ? "all" : "nothing";
      }
      round.recovered = flatten(await collectGarbage(ctx));
      let now = await database(client, name);
      if (now.machine.phase !== "running") {
        // A stop that lands after the commit stops the restored database itself: start it, as an operator would.
        round.notes.push(`the stop landed after the commit: the database was ${now.machine.phase}, and was started again`);
        await client.machine.start(now.machine, { wait: true });
        now = await database(client, name);
        await waitForPostgres(ctx, now.machine);
      }
      round.outcome = now.machine.id === before.machine.id ? "nothing" : "all";
      if (round.outcome === "all" && now.from !== target.point.id) round.problems.push(`the database was restored from ${now.from}, not from ${target.point.id}`);
      const seen = await marks(ctx, now, index).catch((error: unknown) => [`(unreadable: ${message(error)})`]);
      const want = round.outcome === "all" ? ["before-target"] : ["after-target", "before-target"];
      if (seen.join() !== want.join()) round.problems.push(`the database has the marks ${seen.join(", ") || "none"}, not ${want.join(", ")}: not wholly ${round.outcome === "all" ? "restored" : "as it was"}`);
      // The pinned point of how it was before each restore: the run's own, let go so the pool keeps its room.
      for (const entry of await history(client, name)) {
        if (entry.kind === "pre-restore" && entry.at >= started && !(await neededPoints(client)).has(entry.point.id)) await removePoint(ctx, entry.point).catch(() => {});
      }
    } else if (family === "power-cut") {
      round.expected = "all";
      await mark(ctx, before, index, "acknowledged");
      const cut = performance.now();
      await client.machine.restart(before.machine, { force: true, wait: true });
      const now = await database(client, name);
      await waitForPostgres(ctx, now.machine);
      round.recoveryMs = performance.now() - cut;
      round.ran = `stopped by force and started again; Postgres answered after ${ms(round.recoveryMs)}`;
      round.outcome = "all";
      const seen = await marks(ctx, now, index).catch(() => [] as string[]);
      if (!seen.includes("acknowledged")) round.problems.push("a commit acknowledged before the power cut is gone");
      round.recovered = flatten(await collectGarbage(ctx));
    }

    if (round.expected !== "either" && round.outcome !== round.expected) round.problems.push(`the outcome is ${round.outcome}, where the commit says ${round.expected}`);
    round.leftovers = await leftovers(ctx, name, gone);
    round.problems.push(...round.leftovers.map((line) => `left behind: ${line}`));
    const now = await database(client, name);
    const held = await invariant(ctx, now).catch(() => null);
    round.invariant = held?.ok ?? false;
    if (!round.invariant) round.problems.push(`the database's invariant ${held ? `is broken: ${JSON.stringify(held)}` : "could not be read"}`);
    round.writable = await writable(ctx, now);
    if (!round.writable) round.problems.push("the database takes no write");
    if (options.amcheckEvery > 0 && index % options.amcheckEvery === 0) {
      const checked = await amcheck(ctx, now);
      round.amcheck = checked.ok;
      if (!checked.ok) round.problems.push(`pg_amcheck failed: ${checked.output.slice(-500)}`);
    }
  } catch (error) {
    round.problems.push(`the round could not be carried out: ${message(error)}`);
  }
  round.ok = round.problems.length === 0;
  return round;
}

const flatten = (collected: Awaited<ReturnType<typeof collectGarbage>>): string[] => [
  ...collected.recovered,
  ...collected.machines.map((line) => `removed the machine ${line}`),
  ...collected.points.map((line) => `removed the point ${line}`),
  ...collected.disks.map((line) => `removed the disk ${line}`),
];

export function faultMarkdown(report: FaultReport): string {
  const rounds = report.rounds;
  const of = (family: string) => rounds.filter((round) => round.fault.split(":")[0] === family);
  const kills = rounds.filter((round) => round.fault.startsWith("crash-") && !round.fault.endsWith(":random"));
  const asSaid = kills.filter((round) => round.outcome === round.expected);
  const cuts = of("power-cut");
  const amchecked = rounds.filter((round) => round.amcheck !== null);
  const outcomes = (list: FaultRound[]) => `${list.filter((round) => round.outcome === "nothing").length} undone, ${list.filter((round) => round.outcome === "all").length} whole`;
  const families = ["crash-branch", "crash-restore", "stop-branch", "stop-restore", "power-cut"].filter((family) => of(family).length > 0);
  const byFault = [...new Set(rounds.map((round) => round.fault))];
  return [
    `# Fault torture: ${report.db}`,
    "",
    `**${rounds.length} faults under pgbench load (${report.options.clients} clients ${report.load.where}${report.options.rate ? `, ${report.options.rate} transactions a second` : ""}): ${report.sound} all or nothing and sound, ${report.unsound} not.**`,
    "",
    ...families.map((family) => `- ${family}: ${of(family).length} rounds, ${outcomes(of(family))}, ${of(family).filter((round) => round.ok).length} sound.`),
    `- Killed at a known step: the outcome the commit says (nothing before it, all of it after) in ${asSaid.length} of ${kills.length}.`,
    `- Nothing left behind once \`bp gc\` had run: ${rounds.filter((round) => round.leftovers.length === 0).length} of ${rounds.length} rounds.`,
    `- The database after every round: invariant held in ${rounds.filter((round) => round.invariant).length} of ${rounds.length}, took a write in ${rounds.filter((round) => round.writable).length}; pg_amcheck --heapallindexed clean in ${amchecked.filter((round) => round.amcheck).length} of ${amchecked.length}.`,
    ...(cuts.length ? [`- Power cuts: ${cuts.length}; a commit acknowledged just before survived in ${cuts.filter((round) => !round.problems.some((problem) => problem.includes("acknowledged"))).length}; Postgres answered again after a median ${ms(summarize(cuts.map((round) => round.recoveryMs ?? Number.NaN)).median)}.`] : []),
    `- After the load stopped: invariant ${report.parent.invariant ? "held" : "BROKEN"}, pg_amcheck ${report.parent.amcheck === null ? "not run" : report.parent.amcheck ? "clean" : "FAILED"}.`,
    ...(report.pool.before !== null && report.pool.after !== null ? [`- Storage pool used: ${formatSize(report.pool.before)} before, ${formatSize(report.pool.after)} after.`] : []),
    "",
    markdownTable(["Fault", "Rounds", "Undone", "Whole", "Sound", "Operation (median)"], byFault.map((fault) => {
      const list = rounds.filter((round) => round.fault === fault);
      return [fault, list.length, list.filter((round) => round.outcome === "nothing").length, list.filter((round) => round.outcome === "all").length, list.filter((round) => round.ok).length, ms(summarize(list.map((round) => round.opMs || round.recoveryMs || Number.NaN)).median)];
    })),
    "",
    ...(report.unsound ? ["Rounds that were not all or nothing, or not sound:", "", ...rounds.filter((round) => !round.ok).map((round) => `- round ${round.index} (${round.fault}, ${round.ran}): ${round.problems.join("; ")}`), ""] : []),
    "What `bp gc` put right, by kind of fault:",
    "",
    ...byFault.map((fault) => {
      const said = [...new Set(rounds.filter((round) => round.fault === fault).flatMap((round) => round.recovered.filter((line) => !line.startsWith(" ")).map((line) => line.replace(/\S+-f\d+/g, "<branch>").replace(/\b[a-z0-9-]+\.\d+\.[a-z0-9]+\b/g, "<bp>"))))];
      return `- ${fault}: ${said.length ? said.join("; ") : "nothing to put right"}`;
    }),
    "",
  ].join("\n");
}
