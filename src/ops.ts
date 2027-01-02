// What `bp` does to databases, each step timed, so the CLI, the daemon, the torture test and the benchmarks all run the
// same code.

import { randomBytes } from "node:crypto";
import { failed, type Client, type Host, type Json, type NetworkId, type OciMachine, type Point } from "virtax";
import type { AgentConfig, ForkReport, Status } from "../shared/protocol.ts";
import { AgentClient } from "./agent-client.ts";
import { loadCredentials, saveCredential, type Config } from "./config.ts";
import { ensureTls } from "./tls.ts";
import { parseDuration, parseSize } from "./units.ts";
import {
  APP,
  L,
  NET,
  baseDisk,
  currentFirst,
  database,
  databases,
  exists,
  history,
  hostsOf,
  lsnLabel,
  machineName,
  machinesOf,
  neededPoints,
  ownerGone,
  ownerLabel,
  pointName,
  relabel,
  resumeFrom,
  runningWithin,
  toDatabase,
  toHistory,
  until,
  validName,
  type Database,
  type History,
  type PointKind,
} from "./vx.ts";

export interface Ctx {
  client: Client;
  config: Config;
  agent: AgentClient;
  log: (line: string) => void;
  /** Put on what this process makes in steps until it is committed (see `ownerLabel`). */
  owner: string;
  /** Called at each named step of a branch or a restore (`branch:disk`, `restore:committed`…): the fault tests stop
   * there. Without it, BP_CRASH_AT names the one step at which the process kills itself. */
  crashpoint?: (where: string) => Promise<void>;
}

export function context(client: Client, config: Config, log: (line: string) => void = () => {}): Ctx {
  return { client, config, agent: new AgentClient(client, config.agentService), log, owner: ownerLabel() };
}

/** The steps a crash can come between, in order. A crash before `committed` is undone by `bp gc`; after it, finished. */
export const BRANCH_STEPS = ["captured", "disk", "created", "running", "fork-safe", "configured", "host", "committed"] as const;
export const RESTORE_STEPS = ["safety-point", "disk", "created", "running", "fork-safe", "configured", "committed", "cut-over", "retired", "renamed"] as const;

/** A step a crash can come after. With BP_CRASH_AT=<where> the process kills itself there with SIGKILL, so nothing
 * after it runs: no catch, no finally, no cleanup, as when a machine loses power or the process is killed. */
export async function crashpoint(ctx: Ctx, where: string): Promise<void> {
  if (ctx.crashpoint) return ctx.crashpoint(where);
  if (process.env["BP_CRASH_AT"] !== where) return;
  process.stderr.write(`bp: killing itself at ${where} (BP_CRASH_AT)\n`);
  process.kill(process.pid, "SIGKILL");
  await new Promise(() => {});
}

/** Milliseconds each named step took, in the order they ran. */
export type Timings = Record<string, number>;

function timer(): { lap: (name: string) => void; timings: Timings; total: () => number } {
  const start = performance.now();
  let last = start;
  const timings: Timings = {};
  return {
    timings,
    lap(name) {
      const now = performance.now();
      timings[name] = Math.round((now - last) * 10) / 10;
      last = now;
    },
    total: () => Math.round((performance.now() - start) * 10) / 10,
  };
}

const agentConfig = (db: string): Json => ({ db, sampleMs: 1_000 }) satisfies AgentConfig;

function network(ctx: Ctx): NetworkId {
  if (!ctx.config.network) throw new Error("no network is set up for Branchpoint: run `bp init` first");
  return ctx.config.network as NetworkId;
}

export async function waitForPostgres(ctx: Ctx, machine: OciMachine, timeoutMs = 180_000): Promise<Status> {
  return until(`postgres in ${machine.name ?? machine.id}`, async () => {
    const status = await ctx.agent.status(machine, 3_000);
    return status.pg.up && !status.pg.inRecovery ? status : undefined;
  }, timeoutMs, 200);
}

/** Waits until the agent of a machine started from a point has made Postgres safe. While the agent does not answer it
 * looks at the machine, and gives up at once when it is no longer to run (stopped, removed): then nothing will. */
export async function waitForFork(ctx: Ctx, machine: OciMachine, timeoutMs = 60_000): Promise<ForkReport> {
  const what = `the fork of ${machine.name ?? machine.id}`;
  const deadline = Date.now() + timeoutMs;
  let last: unknown = null;
  for (;;) {
    try {
      const fork = (await ctx.agent.status(machine, 3_000)).fork;
      if (fork && fork.machine === machine.id && fork.done) return fork;
    } catch (error) {
      last = error;
      const now = await ctx.client.machine.get(machine.id).catch(() => null);
      if (now?.wanted !== "running") throw new Error(`${what} will not be made safe: the machine ${now ? `is wanted ${now.wanted}` : "is gone"}`);
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what} to be made safe${last ? `: ${last instanceof Error ? last.message : String(last)}` : ""}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** A fork is handed over only when every step of making it safe went through. */
function madeSafe(fork: ForkReport): ForkReport {
  if (fork.errors.length > 0) throw new Error(`the fork was not made safe: ${fork.errors.join("; ")}`);
  return fork;
}

// --- making ---------------------------------------------------------------------------------------------------------

export interface CreateOptions {
  cpus?: number;
  memory?: string;
  disk?: string;
  idle?: string;
  every?: string;
  keep?: string;
  host?: boolean;
}

export async function create(ctx: Ctx, name: string, options: CreateOptions = {}): Promise<{ db: Database; host: Host | null; timings: Timings; total: number }> {
  const { client, config } = ctx;
  validName(name);
  if (await exists(client, name)) throw new Error(`a database named ${name} exists already`);
  const d = config.defaults;
  const idle = options.idle ?? d.idle;
  const every = options.every ?? d.every;
  const keep = options.keep ?? d.keep;
  parseDuration(idle);
  parseDuration(every);
  const clock = timer();

  const password = randomBytes(18).toString("base64url");
  const store = await client.secret.createStore({ name: machineName(name), secrets: { POSTGRES_PASSWORD: password }, labels: { [L.app]: APP, [L.root]: name } });
  saveCredential(name, password);
  clock.lap("secret");

  ctx.log(`making the boot disk from ${config.image}`);
  const base = await baseDisk(client, config.image);
  let boot = await client.disk.copy(base, { name: `${machineName(name)}-boot`, labels: { [L.app]: APP, [L.db]: name, [L.owner]: ctx.owner } }, { wait: true });
  const size = parseSize(options.disk ?? d.disk);
  if (size > boot.size) boot = await client.disk.grow(boot, { size });
  const image = await client.image.oci(boot);
  clock.lap("disk");

  const labels = {
    [L.app]: APP,
    [L.db]: name,
    [L.root]: name,
    [L.made]: String(Date.now()),
    [L.idle]: idle,
    [L.every]: every,
    [L.keep]: keep,
  };
  let machine = await client.machine.create({
    name: machineName(name),
    from: image,
    cpus: options.cpus ?? d.cpus,
    memory: parseSize(options.memory ?? d.memory),
    args: ["postgres", "-c", `shared_buffers=${d.sharedBuffers}`, "-c", "listen_addresses=*"],
    env: { POSTGRES_PASSWORD: client.secret.ref(store, "POSTGRES_PASSWORD") },
    services: [{ service: config.agentService, config: agentConfig(name) }],
    devices: [client.machine.device.net({ name: NET, network: network(ctx) })],
    labels,
  });
  machine = await runningWithin(client, machine);
  clock.lap("machine");

  ctx.log("waiting for postgres (initdb runs on the first boot)");
  await waitForPostgres(ctx, machine);
  clock.lap("postgres");

  let host: Host | null = null;
  if (config.domain && options.host !== false) {
    const tls = ensureTls(config.domain);
    const turned = await ctx.agent.tls(machine, tls.certificate, tls.key);
    if (!turned.ssl) ctx.log("warning: postgres did not turn TLS on; see its log with `vx machine logs`");
    host = await ensureHost(ctx, name, machine);
    clock.lap("host");
  }
  return { db: (await database(client, name))!, host, timings: clock.timings, total: clock.total() };
}

export async function ensureHost(ctx: Ctx, name: string, machine: OciMachine): Promise<Host | null> {
  const { client, config } = ctx;
  if (!config.domain) return null;
  const [made] = await hostsOf(client, name);
  if (made) return made.to?.machine === machine.id ? made : client.host.point(made, { machine, port: 5432 });
  // pass: TLS goes through to Postgres, routed by the name the client sends (SNI). wakes: a connection to a hibernated
  // database is held while it wakes and then carried to it.
  return client.host.create({
    hostname: `${name}.${config.domain}`,
    mode: "pass",
    to: { machine, port: 5432 },
    wakes: true,
    name: machineName(name),
    labels: { [L.app]: APP, [L.db]: name },
  });
}

/**
 * Moves every database to a new domain, as when the server's address changed and, with sslip.io, its domain with it.
 * A database's host is named `<name>.<domain>`, and virtax cannot rename a host: each is made again under the new
 * name, pointed at the same machine. Each database's Postgres is given the certificate for the new domain through its
 * agent; one that sleeps is woken for that and put back to sleep, one that is stopped keeps its old certificate (and
 * says so). A branch a running `bp` is still making is left alone. `config.domain` must be the new domain already.
 */
export async function moveDomain(ctx: Ctx): Promise<string[]> {
  const { client, config } = ctx;
  const domain = config.domain;
  if (!domain) throw new Error("no domain is set: bp init --domain <domain>");
  const tls = ensureTls(domain);
  const said: string[] = [];
  const hosts = await client.host.list({ labels: { [L.app]: APP } });
  for (const db of await databases(client)) {
    if (db.owner && !ownerGone(db.owner)) {
      said.push(`${db.name}: still being made by a bp that runs: left as it is`);
      continue;
    }
    const mine = hosts.filter((host) => host.labels?.[L.db] === db.name);
    const hostname = `${db.name}.${domain}`;
    // The certificate, which Postgres keeps on its disk: given to it running.
    const asleep = db.machine.phase === "hibernated";
    if (db.machine.phase === "running" || asleep) {
      if (asleep) {
        await client.machine.wake(db.machine, { wait: true });
        await waitForPostgres(ctx, db.machine);
      }
      const turned = await ctx.agent.tls(db.machine, tls.certificate, tls.key);
      if (asleep) await client.machine.hibernate(db.machine, { wait: true });
      said.push(`${db.name}: certificate for *.${domain}${turned.ssl ? "" : ", but Postgres did not turn TLS on"}${asleep ? " (woken for it, and asleep again)" : ""}`);
    } else {
      said.push(`${db.name}: ${db.machine.phase}, so it keeps its old certificate until it runs and bp init is run again`);
    }
    // The host, made again under the new name. A database made without one stays without.
    if (mine.length === 0 || mine.every((host) => host.hostname === hostname)) continue;
    for (const host of mine) await client.host.remove(host);
    await ensureHost(ctx, db.name, db.machine);
    said.push(`${db.name}: reached at ${hostname} (was ${mine.map((host) => host.hostname).join(", ")})`);
  }
  return said;
}

// --- points ---------------------------------------------------------------------------------------------------------

export interface Captured {
  history: History;
  /** The capture call, from asking to the cluster's answer. */
  captureMs: number;
  /** Then, until the agent had marked this capture and the mark was on the point. */
  markMs: number;
}

/** How long to wait for the agent to mark a capture: its worker runs the hook just after the cluster agrees. */
const MARK_WAIT_MS = 3_000;

/**
 * Takes a point of a database. The agent's before-capture hook marks the WAL position in the machine's memory just
 * before the capture; it is read back and kept on the point as a label.
 *
 * The capture call answers once the cluster has agreed, before the machine's worker has run the hook and captured
 * it. So the agent's count of captures is read first, and the mark is taken only once the count has gone up: the
 * mark of this capture, never the one before it, whatever the clocks say.
 */
export async function capture(ctx: Ctx, db: Database, kind: PointKind, options: { pin?: boolean; labels?: Record<string, string> } = {}): Promise<Captured> {
  const { client } = ctx;
  const running = db.machine.phase === "running";
  const before = running ? await ctx.agent.status(db.machine, 3_000).then((status) => status.captures, () => null) : null;
  const at = Date.now();
  const started = performance.now();
  let point = await client.machine.capture(db.machine, {
    name: pointName(db.name, kind, at),
    labels: { ...options.labels, [L.app]: APP, [L.db]: db.name, [L.kind]: kind, [L.at]: String(at), ...(options.pin ? { [L.pin]: "true" } : {}) },
  });
  const captureMs = performance.now() - started;
  if (before !== null) {
    const mark = await until(
      `the agent of ${db.name} to mark the capture`,
      async () => {
        const status = await ctx.agent.status(db.machine, 2_000);
        return status.captures > before ? status.lastCapture ?? undefined : undefined;
      },
      MARK_WAIT_MS,
      10,
    ).catch((error: unknown) => {
      ctx.log(`warning: ${point.id} has no LSN: ${error instanceof Error ? error.message : String(error)} (is before-capture among the agent's hooks?)`);
      return null;
    });
    if (mark) point = await relabel(client, point, { [L.lsn]: lsnLabel(mark.lsn) });
  }
  const markMs = performance.now() - started - captureMs;
  if (options.pin) await client.point.pin(point).catch(() => {});
  return { history: toHistory(point)!, captureMs, markMs };
}

/** The newest point of a database taken at or before a moment. */
export async function pointAt(ctx: Ctx, name: string, at: Date): Promise<History> {
  const points = (await history(ctx.client, name)).filter((entry) => entry.at <= at.getTime() && !entry.point.failed);
  const found = points.at(-1);
  if (!found) throw new Error(`${name} has no point at or before ${at.toISOString()}: \`bp points ${name}\` shows them`);
  return found;
}

export async function resolvePoint(ctx: Ctx, id: string): Promise<Point> {
  return ctx.client.point.get(id as Point["id"]);
}

export async function pin(ctx: Ctx, id: string, on: boolean): Promise<History> {
  let point = await resolvePoint(ctx, id);
  point = await relabel(ctx.client, point, { [L.pin]: on ? "true" : undefined });
  // virtax's own pin keeps the point on the worker's disk, so a restore from it does not read the pool.
  await (on ? ctx.client.point.pin(point) : ctx.client.point.unpin(point)).catch(() => {});
  return toHistory(point)!;
}

// --- branching ------------------------------------------------------------------------------------------------------

export interface Branched {
  db: Database;
  point: History;
  fork: ForkReport;
  host: Host | null;
  timings: Timings;
  /** From asking for the point to a branch whose Postgres is safe to use. */
  total: number;
}

export interface BranchOptions {
  /** Start from this point instead of capturing the parent now. */
  point?: string;
  /** Start from the newest point at or before this moment. */
  at?: Date;
  host?: boolean;
  kind?: PointKind;
  idle?: string;
  every?: string;
}

/**
 * Starts a database that carries on from its parent: now, or from a point of its history. Its memory is the point's,
 * shared copy-on-write, so its buffer cache is warm from the first query.
 *
 * All or nothing. What it makes on the way (the point, the disk, the machine, the host) carries this process as its
 * owner, and the last step, taking the owner off the machine, commits the branch. A step that fails takes away what
 * came before it; a `bp` killed on the way leaves it to `bp gc`, which takes away a branch whose owner has gone.
 */
export async function branch(ctx: Ctx, parentName: string, name: string, options: BranchOptions = {}): Promise<Branched> {
  const { client, config } = ctx;
  validName(name);
  const parent = await database(client, parentName);
  await nameIsFree(ctx, name);
  const clock = timer();
  const owner = { [L.owner]: ctx.owner };

  let point: History;
  let madeForIt: Point | null = null;
  if (options.point) {
    point = toHistory(await resolvePoint(ctx, options.point)) ?? (() => { throw new Error(`${options.point} is not a Branchpoint point`); })();
  } else if (options.at) {
    point = await pointAt(ctx, parentName, options.at);
  } else {
    const captured = await capture(ctx, parent, options.kind ?? "branch", { labels: owner });
    point = captured.history;
    madeForIt = point.point;
    clock.lap("capture");
    // The call itself, and reading the agent's WAL mark after it, apart.
    clock.timings["capture"] = Math.round(captured.captureMs * 10) / 10;
    clock.timings["mark"] = Math.round(captured.markMs * 10) / 10;
  }
  if (!("capture" in clock.timings)) clock.lap("capture");

  try {
    await crashpoint(ctx, "branch:captured");
    const labels = {
      [L.app]: APP,
      [L.db]: name,
      [L.parent]: parent.name,
      [L.root]: parent.root,
      [L.from]: point.point.id,
      [L.made]: String(Date.now()),
      [L.idle]: options.idle ?? config.defaults.idle,
      [L.every]: options.every ?? "off",
      [L.keep]: parent.keep,
      ...owner,
    };
    const from = await resumeFrom(client, point.point, `${machineName(name)}-boot`, { [L.app]: APP, [L.db]: name, ...owner });
    clock.lap("disk");
    await crashpoint(ctx, "branch:disk");

    // A machine from a point keeps the point's devices: every one of them is given again, the net on the same network.
    let machine = (await client.machine.create({
      name: machineName(name),
      from,
      devices: [client.machine.device.net({ name: NET, network: network(ctx) })],
      labels,
    })) as OciMachine;
    await crashpoint(ctx, "branch:created");
    machine = await runningWithin(client, machine);
    clock.lap("start");
    await crashpoint(ctx, "branch:running");

    const fork = madeSafe(await waitForFork(ctx, machine));
    clock.lap("fork-safe");
    await crashpoint(ctx, "branch:fork-safe");
    // The agent came along configured as the parent's: tell it which database it is now.
    machine = await client.machine.configureService(machine, config.agentService, agentConfig(name));
    await crashpoint(ctx, "branch:configured");

    const host = options.host === false ? null : await ensureHost(ctx, name, machine);
    clock.lap("host");
    await crashpoint(ctx, "branch:host");

    // The commit: the branch is whole, and a database like any other from here.
    await relabel(client, machine, { [L.owner]: undefined });
    clock.lap("commit");
    await crashpoint(ctx, "branch:committed");
    return { db: await database(client, name), point, fork, host, timings: clock.timings, total: clock.total() };
  } catch (error) {
    await undoBranch(ctx, name, ctx.owner, madeForIt).catch((undo: unknown) => ctx.log(`the half-made branch ${name} stays for \`bp gc\`: ${String(undo)}`));
    throw error;
  }
}

/** A name a database already has is refused, with a word on how to free it when a crashed `bp` left it half made. */
async function nameIsFree(ctx: Ctx, name: string): Promise<void> {
  const [found] = await machinesOf(ctx.client, name);
  if (!found) return;
  if (found.owner && ownerGone(found.owner)) throw new Error(`a branch named ${name} was left half made by a \`bp\` that has gone: \`bp gc\` takes it away`);
  throw new Error(`a database named ${name} exists already`);
}

/** Takes away what one owner made of a branch that was not committed: its host, its machine with its disks, a disk
 * made for a machine that never was, and the point taken for it, unless something else needs that point. */
async function undoBranch(ctx: Ctx, name: string, owner: string, point: Point | null): Promise<string[]> {
  const { client } = ctx;
  const done: string[] = [];
  const machines = (await client.machine.list({ labels: { [L.app]: APP, [L.db]: name } })).filter((machine) => machine.labels?.[L.owner] === owner);
  for (const machine of machines) {
    for (const host of await hostsOf(client, name)) {
      if (host.to?.machine === machine.id) await client.host.remove(host).then(() => done.push(`removed the host ${host.hostname}`), () => {});
    }
    await client.machine.stop(machine.id, { force: true, wait: true }).catch(() => {});
    await client.machine.remove(machine.id, { disks: "all" });
    done.push(`removed the machine ${machine.id} with its disks`);
  }
  for (const disk of await client.disk.list({ labels: { [L.app]: APP, [L.db]: name, [L.owner]: owner } })) {
    await client.disk.remove(disk).then(() => done.push(`removed the disk ${disk.id}`), () => {});
  }
  if (point && !(await neededPoints(client)).has(point.id)) {
    await removePoint(ctx, point);
    done.push(`removed the point ${point.id}`);
  }
  return done;
}

// --- restoring ------------------------------------------------------------------------------------------------------

export interface Restored {
  db: Database;
  point: History;
  safety: History | null;
  fork: ForkReport;
  timings: Timings;
  total: number;
}

/**
 * Puts a database back as it was at a point. A new machine starts from the point beside the current one; once its
 * Postgres is safe, the database's host is pointed at it and the old machine goes. Clients see the switch as one
 * dropped connection. A point of the database as it was just before is kept and pinned, so a restore can be undone.
 *
 * All or nothing, with one commit: a single change that gives the new machine the database's name, one generation
 * above the old machine's. Before it, the database is as it was, and a failure takes the new machine away (`bp gc`
 * does, for a `bp` killed on the way). After it, the new machine is the database, and what is left (the hosts, the
 * old machine) is finished, by this call or by `bp gc`.
 */
export async function restore(ctx: Ctx, name: string, target: { point?: string; at?: Date }): Promise<Restored> {
  const { client, config } = ctx;
  const db = await database(client, name);
  const clock = timer();
  const point = target.point ? toHistory(await resolvePoint(ctx, target.point)) : await pointAt(ctx, name, target.at ?? new Date());
  if (!point || point.db !== name) throw new Error(`that point is not one of ${name}'s`);

  const safety = db.machine.phase === "running" || db.machine.phase === "hibernated" ? (await capture(ctx, db, "pre-restore", { pin: true })).history : null;
  clock.lap("safety-point");

  let machine: OciMachine;
  let fork: ForkReport;
  try {
    await crashpoint(ctx, "restore:safety-point");
    const stamp = Date.now().toString(36);
    const from = await resumeFrom(client, point.point, `${machineName(name)}-boot-${stamp}`, { [L.app]: APP, [L.db]: name, [L.owner]: ctx.owner });
    clock.lap("disk");
    await crashpoint(ctx, "restore:disk");
    const { [L.db]: _db, [L.owner]: _owner, ...kept } = db.machine.labels ?? {};
    machine = (await client.machine.create({
      name: `${machineName(name)}-restore-${stamp}`,
      from,
      devices: [client.machine.device.net({ name: NET, network: network(ctx) })],
      labels: { ...kept, [L.restoring]: name, [L.from]: point.point.id, [L.gen]: String(db.gen + 1), [L.owner]: ctx.owner },
    })) as OciMachine;
    await crashpoint(ctx, "restore:created");
    machine = await runningWithin(client, machine);
    clock.lap("start");
    await crashpoint(ctx, "restore:running");
    fork = madeSafe(await waitForFork(ctx, machine));
    await crashpoint(ctx, "restore:fork-safe");
    machine = await client.machine.configureService(machine, config.agentService, agentConfig(name));
    clock.lap("fork-safe");
    await crashpoint(ctx, "restore:configured");
  } catch (error) {
    await undoRestore(ctx, name, ctx.owner).catch((undo: unknown) => ctx.log(`the restore's machine stays for \`bp gc\`: ${String(undo)}`));
    // Nothing changed: the point of how it was is of no use.
    if (safety) await removePoint(ctx, safety.point).catch(() => {});
    throw error;
  }

  // The commit.
  await relabel(client, machine, { [L.db]: name, [L.restoring]: undefined, [L.owner]: undefined });
  clock.lap("commit");
  await crashpoint(ctx, "restore:committed");
  await finishRestore(ctx, name, clock).catch((error: unknown) => {
    throw new Error(`${name} is restored, but not all moved over yet (\`bp gc\` finishes it): ${error instanceof Error ? error.message : String(error)}`);
  });
  return { db: await database(client, name), point, safety, fork, timings: clock.timings, total: clock.total() };
}

/** Takes away a restore's machine that one owner made and did not commit, with its disks, and a disk made for a
 * machine that never was. */
async function undoRestore(ctx: Ctx, name: string, owner: string): Promise<string[]> {
  const { client } = ctx;
  const done: string[] = [];
  for (const machine of await client.machine.list({ labels: { [L.app]: APP, [L.restoring]: name } })) {
    if (machine.labels?.[L.owner] !== owner) continue;
    await client.machine.stop(machine.id, { force: true, wait: true }).catch(() => {});
    await client.machine.remove(machine.id, { disks: "all" });
    done.push(`removed the machine ${machine.id} with its disks`);
  }
  for (const disk of await client.disk.list({ labels: { [L.app]: APP, [L.db]: name, [L.owner]: owner } })) {
    await client.disk.remove(disk).then(() => done.push(`removed the disk ${disk.id}`), () => {});
  }
  return done;
}

/**
 * The rest of a committed restore: the database's hosts pointed at its machine, the machines it replaced retired, and
 * its machine given the database's own name. Each part is done only if it is not done yet, so `bp gc` runs it again
 * for a restore that a crash cut short after its commit.
 */
export async function finishRestore(ctx: Ctx, name: string, clock?: ReturnType<typeof timer>): Promise<string[]> {
  const { client } = ctx;
  const [now, ...replaced] = await machinesOf(client, name);
  if (!now) throw new Error(`there is no database named ${name}`);
  const done: string[] = [];
  for (const host of await hostsOf(client, name)) {
    if (host.to?.machine === now.machine.id) continue;
    await client.host.point(host, { machine: now.machine, port: 5432 });
    done.push(`pointed ${host.hostname} at ${now.machine.id}`);
  }
  clock?.lap("cut-over");
  await crashpoint(ctx, "restore:cut-over");
  for (const old of replaced) {
    await client.machine.stop(old.machine, { force: true, wait: true }).catch(() => {});
    await client.machine.remove(old.machine, { disks: "all" }).then(
      () => done.push(`retired ${old.machine.id}`),
      (error: unknown) => ctx.log(`the old machine ${old.machine.id} stays: ${String(error)}`),
    );
  }
  clock?.lap("retire-old");
  await crashpoint(ctx, "restore:retired");
  if (now.machine.name !== machineName(name)) {
    await relabel(client, now.machine, {}, machineName(name));
    done.push(`named ${now.machine.id} ${machineName(name)}`);
  }
  await crashpoint(ctx, "restore:renamed");
  return done;
}

// --- sleeping -------------------------------------------------------------------------------------------------------

export async function hibernate(ctx: Ctx, name: string): Promise<{ ms: number; outcome: string }> {
  const db = await database(ctx.client, name);
  const started = performance.now();
  const arrival = await ctx.client.machine.hibernate(db.machine, { wait: true });
  return { ms: performance.now() - started, outcome: "arrived" in arrival ? "hibernated" : "calledOff" in arrival ? `called off: ${arrival.why}` : "overtaken" };
}

export async function wake(ctx: Ctx, name: string): Promise<{ ms: number; outcome: string }> {
  const db = await database(ctx.client, name);
  const started = performance.now();
  const arrival = await ctx.client.machine.wake(db.machine, { wait: true });
  return { ms: performance.now() - started, outcome: "arrived" in arrival ? "running" : "calledOff" in arrival ? `called off: ${arrival.why}` : "overtaken" };
}

// --- removing -------------------------------------------------------------------------------------------------------

export async function remove(ctx: Ctx, name: string, options: { keepPoints?: boolean } = {}): Promise<{ points: number; branches: string[] }> {
  const { client } = ctx;
  const all = await machinesOf(client, name);
  const db = all[0];
  if (!db) throw new Error(`there is no database named ${name}: \`bp list\` shows them`);
  const branches = (await databases(client)).filter((other) => other.parent === name).map((other) => other.name);

  for (const host of await hostsOf(client, name)) await client.host.remove(host);
  // Every machine of it: a restore cut short after its commit leaves two, and one cut short before it a third.
  const restoring = await client.machine.list({ labels: { [L.app]: APP, [L.restoring]: name } });
  for (const machine of [...all.map((each) => each.machine), ...restoring]) {
    await client.machine.stop(machine.id, { force: true, wait: true }).catch(() => {});
    await client.machine.remove(machine.id, { disks: "all" });
  }

  let points = 0;
  if (!options.keepPoints) {
    const needed = await neededPoints(client);
    const mine = await history(client, name);
    // The point this branch started from is its parent's, and goes with it when nothing else needs it.
    const source = db.from ? await client.point.get(db.from as Point["id"]).then(toHistory, () => null) : null;
    const madeForIt = source !== null && ["branch", "torture", "bench"].includes(source.kind);
    for (const entry of [...mine, ...(madeForIt ? [source] : [])]) {
      if (needed.has(entry.point.id)) continue;
      await removePoint(ctx, entry.point);
      points += 1;
    }
  }

  // A family's secret store and password go with the last of its databases.
  const family = (await databases(client)).filter((other) => other.root === db.root);
  if (family.length === 0) {
    for (const store of await client.secret.listStores({ labels: { [L.app]: APP, [L.root]: db.root } })) await client.secret.removeStore(store).catch(() => {});
    if (loadCredentials()[db.root] !== undefined) saveCredential(db.root, undefined);
  }
  return { points, branches };
}

/** What a run that failed half way left of a database it was making: its machine with its disks, or its disks
 * alone when no machine was made. */
export async function removeLeftovers(ctx: Ctx, name: string): Promise<void> {
  await remove(ctx, name).catch(() => {});
  for (const disk of await ctx.client.disk.list({ labels: { [L.app]: APP, [L.db]: name } }).catch(() => [])) {
    await ctx.client.disk.remove(disk).catch(() => {});
  }
}

/** Points of these kinds that no machine was started from, or still runs on: a branch that failed before its machine
 * ran leaves its point behind, and points hold room in the pool. */
export async function removeOrphanPoints(ctx: Ctx, db: string, kinds: readonly PointKind[]): Promise<number> {
  const needed = await neededPoints(ctx.client);
  let removed = 0;
  for (const entry of await history(ctx.client, db)) {
    if (!kinds.includes(entry.kind) || needed.has(entry.point.id)) continue;
    await removePoint(ctx, entry.point).then(() => (removed += 1), () => {});
  }
  return removed;
}

/**
 * Puts right what a `bp` killed on the way left half done. A branch it had not committed is taken away. A restore it
 * had not committed is taken away, and the database stays as it was; a restore it had committed is finished. What a
 * `bp` that still runs is making is left alone.
 */
export async function recover(ctx: Ctx, options: { dryRun?: boolean } = {}): Promise<string[]> {
  const { client } = ctx;
  const said: string[] = [];
  const indent = (lines: string[]) => lines.map((line) => `  ${line}`);
  const machines = await client.machine.list({ labels: { [L.app]: APP } });
  for (const machine of machines) {
    const labels = machine.labels ?? {};
    const owner = labels[L.owner];
    if (!owner || labels[L.load] || !ownerGone(owner)) continue;
    const restoring = labels[L.restoring];
    const name = labels[L.db];
    if (restoring) {
      said.push(`undid the restore of ${restoring} that ${owner} had not committed`);
      if (!options.dryRun) said.push(...indent(await undoRestore(ctx, restoring, owner)));
    } else if (name) {
      const from = labels[L.from] ? await client.point.get(labels[L.from] as Point["id"]).catch(() => null) : null;
      said.push(`undid the branch ${name} that ${owner} had not committed`);
      if (!options.dryRun) said.push(...indent(await undoBranch(ctx, name, owner, from?.labels?.[L.owner] === owner ? from : null)));
    }
  }
  // A restore committed and not finished: two machines with one name, a host not at the database's machine, or the
  // machine without the database's own name. Read in two lists, whatever the number of databases.
  const byName = new Map<string, Database[]>();
  for (const db of (said.length > 0 ? await client.machine.list({ labels: { [L.app]: APP } }) : machines).map(toDatabase)) {
    if (db) byName.set(db.name, [...(byName.get(db.name) ?? []), db].sort(currentFirst));
  }
  const hosts = await client.host.list({ labels: { [L.app]: APP } });
  for (const [name, [now, ...replaced]] of byName) {
    if (!now || now.owner) continue;
    const astray = hosts.some((host) => host.labels?.[L.db] === name && host.to?.machine !== now.machine.id);
    const misnamed = now.gen > 0 && now.machine.name !== machineName(name);
    if (replaced.length === 0 && !astray && !misnamed) continue;
    said.push(`finished the restore of ${name}, which had been committed`);
    if (!options.dryRun) said.push(...indent(await finishRestore(ctx, name)));
  }
  return said;
}

export interface Collected {
  /** Branches and restores a `bp` killed on the way left half done: undone, or finished. */
  recovered: string[];
  machines: string[];
  points: string[];
  disks: string[];
}

/**
 * Half-done branches and restores put right (see `recover`), then what Branchpoint left behind and nothing needs,
 * removed: torture's load machines, the machines of restores from before owners that did not finish (when they no
 * longer run), points taken for branches, torture and bench that no machine was started from or runs on (pinned ones
 * stay), and Branchpoint's disks no machine uses (not the base disk, nor a point's own). Points and disks hold room in
 * the storage pool. What a `bp` that still runs owns is left alone, so it can run beside any other `bp`.
 */
export async function collectGarbage(ctx: Ctx, options: { dryRun?: boolean } = {}): Promise<Collected> {
  const { client } = ctx;
  const collected: Collected = { recovered: await recover(ctx, options), machines: [], points: [], disks: [] };
  for (const machine of await client.machine.list({ labels: { [L.app]: APP } })) {
    const labels = machine.labels ?? {};
    if (!ownerGone(labels[L.owner])) continue;
    const restoring = labels[L.restoring] !== undefined && !labels[L.owner] && machine.phase !== "running";
    if (!labels[L.load] && !restoring) continue;
    collected.machines.push(`${machine.name ?? machine.id} (${machine.id})`);
    if (options.dryRun) continue;
    await client.machine.stop(machine.id, { force: true, wait: true }).catch(() => {});
    await client.machine.remove(machine.id, { disks: "all" }).catch((error: unknown) => ctx.log(`${machine.id} stays: ${String(error)}`));
  }
  const needed = await neededPoints(client);
  for (const entry of await history(client)) {
    if (!["branch", "torture", "bench"].includes(entry.kind) || entry.pinned || needed.has(entry.point.id)) continue;
    if (!ownerGone(entry.point.labels?.[L.owner])) continue;
    collected.points.push(`${entry.point.name ?? entry.point.id} (${entry.point.id})`);
    if (!options.dryRun) await removePoint(ctx, entry.point).catch((error: unknown) => ctx.log(`${entry.point.id} stays: ${String(error)}`));
  }
  for (const disk of await client.disk.list({ labels: { [L.app]: APP }, unused: true })) {
    if (disk.frozen || disk.labels?.[L.base] !== undefined || !ownerGone(disk.labels?.[L.owner])) continue;
    collected.disks.push(`${disk.name ?? disk.id} (${disk.id})`);
    if (!options.dryRun) await client.disk.remove(disk).catch((error: unknown) => ctx.log(`${disk.id} stays: ${String(error)}`));
  }
  return collected;
}

export async function removePoint(ctx: Ctx, point: Point): Promise<void> {
  await ctx.client.point.unpin(point).catch(() => {});
  try {
    await ctx.client.point.remove(point);
  } catch (error) {
    if (!failed(error, "missing")) throw error;
  }
}

export function password(db: Database): string | undefined {
  return loadCredentials()[db.root];
}
