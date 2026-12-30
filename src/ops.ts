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
  database,
  databases,
  exists,
  history,
  hostsOf,
  lsnLabel,
  machineName,
  neededPoints,
  pointName,
  relabel,
  resumeFrom,
  runningWithin,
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
}

export function context(client: Client, config: Config, log: (line: string) => void = () => {}): Ctx {
  return { client, config, agent: new AgentClient(client, config.agentService), log };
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

/** Waits until the agent of a machine started from a point has made Postgres safe. */
export async function waitForFork(ctx: Ctx, machine: OciMachine, timeoutMs = 60_000): Promise<ForkReport> {
  return until(`the fork of ${machine.name ?? machine.id} to be made safe`, async () => {
    const fork = (await ctx.agent.status(machine, 3_000)).fork;
    return fork && fork.machine === machine.id && fork.done ? fork : undefined;
  }, timeoutMs, 25);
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
  let boot = await client.disk.copy(base, { name: `${machineName(name)}-boot`, labels: { [L.app]: APP, [L.db]: name } }, { wait: true });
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
export async function capture(ctx: Ctx, db: Database, kind: PointKind, options: { pin?: boolean } = {}): Promise<Captured> {
  const { client } = ctx;
  const running = db.machine.phase === "running";
  const before = running ? await ctx.agent.status(db.machine, 3_000).then((status) => status.captures, () => null) : null;
  const at = Date.now();
  const started = performance.now();
  let point = await client.machine.capture(db.machine, {
    name: pointName(db.name, kind, at),
    labels: { [L.app]: APP, [L.db]: db.name, [L.kind]: kind, [L.at]: String(at), ...(options.pin ? { [L.pin]: "true" } : {}) },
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

/** Starts a database that carries on from its parent: now, or from a point of its history. Its memory is the point's,
 * shared copy-on-write, so its buffer cache is warm from the first query. */
export async function branch(ctx: Ctx, parentName: string, name: string, options: BranchOptions = {}): Promise<Branched> {
  const { client, config } = ctx;
  validName(name);
  const parent = await database(client, parentName);
  if (await exists(client, name)) throw new Error(`a database named ${name} exists already`);
  const clock = timer();

  let point: History;
  if (options.point) {
    point = toHistory(await resolvePoint(ctx, options.point)) ?? (() => { throw new Error(`${options.point} is not a Branchpoint point`); })();
  } else if (options.at) {
    point = await pointAt(ctx, parentName, options.at);
  } else {
    const captured = await capture(ctx, parent, options.kind ?? "branch");
    point = captured.history;
    clock.lap("capture");
    // The call itself, and reading the agent's WAL mark after it, apart.
    clock.timings["capture"] = Math.round(captured.captureMs * 10) / 10;
    clock.timings["mark"] = Math.round(captured.markMs * 10) / 10;
  }
  if (!("capture" in clock.timings)) clock.lap("capture");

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
  };
  const from = await resumeFrom(client, point.point, `${machineName(name)}-boot`, { [L.app]: APP, [L.db]: name });
  clock.lap("disk");

  // A machine from a point keeps the point's devices: every one of them is given again, the net on the same network.
  let machine = (await client.machine.create({
    name: machineName(name),
    from,
    devices: [client.machine.device.net({ name: NET, network: network(ctx) })],
    labels,
  })) as OciMachine;
  machine = await runningWithin(client, machine);
  clock.lap("start");

  const fork = await waitForFork(ctx, machine);
  clock.lap("fork-safe");
  // The agent came along configured as the parent's: tell it which database it is now.
  machine = await client.machine.configureService(machine, config.agentService, agentConfig(name));

  const host = options.host === false ? null : await ensureHost(ctx, name, machine);
  clock.lap("host");
  return { db: (await database(client, name))!, point, fork, host, timings: clock.timings, total: clock.total() };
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
 */
export async function restore(ctx: Ctx, name: string, target: { point?: string; at?: Date }): Promise<Restored> {
  const { client, config } = ctx;
  const db = await database(client, name);
  const clock = timer();
  const point = target.point ? toHistory(await resolvePoint(ctx, target.point)) : await pointAt(ctx, name, target.at ?? new Date());
  if (!point || point.db !== name) throw new Error(`that point is not one of ${name}'s`);

  const safety = db.machine.phase === "running" || db.machine.phase === "hibernated" ? (await capture(ctx, db, "pre-restore", { pin: true })).history : null;
  clock.lap("safety-point");

  const stamp = Date.now().toString(36);
  const from = await resumeFrom(client, point.point, `${machineName(name)}-boot-${stamp}`, { [L.app]: APP, [L.db]: name });
  clock.lap("disk");
  const { [L.db]: _db, ...kept } = db.machine.labels ?? {};
  let machine = (await client.machine.create({
    name: `${machineName(name)}-restore-${stamp}`,
    from,
    devices: [client.machine.device.net({ name: NET, network: network(ctx) })],
    labels: { ...kept, [L.restoring]: name, [L.from]: point.point.id },
  })) as OciMachine;
  machine = await runningWithin(client, machine);
  clock.lap("start");
  const fork = await waitForFork(ctx, machine);
  machine = await client.machine.configureService(machine, config.agentService, agentConfig(name));
  clock.lap("fork-safe");

  for (const host of await hostsOf(client, name)) await client.host.point(host, { machine, port: 5432 });
  clock.lap("cut-over");

  await client.machine.stop(db.machine, { force: true, wait: true }).catch(() => {});
  await client.machine.remove(db.machine, { disks: "all" }).catch((error: unknown) => ctx.log(`the old machine stays: ${String(error)}`));
  machine = (await relabel(client, machine, { [L.restoring]: undefined, [L.db]: name }, machineName(name))) as OciMachine;
  clock.lap("retire-old");
  return { db: (await database(client, name))!, point, safety, fork, timings: clock.timings, total: clock.total() };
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
  const db = await database(client, name);
  const branches = (await databases(client)).filter((other) => other.parent === name).map((other) => other.name);

  for (const host of await hostsOf(client, name)) await client.host.remove(host);
  await client.machine.stop(db.machine, { force: true, wait: true }).catch(() => {});
  await client.machine.remove(db.machine, { disks: "all" });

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

export interface Collected {
  machines: string[];
  points: string[];
  disks: string[];
}

/**
 * What Branchpoint left behind and nothing needs, removed: torture's load machines, the machines of restores that did
 * not finish (when they no longer run), points taken for branches, torture and bench that no machine was started from
 * or runs on (pinned ones stay), and Branchpoint's disks no machine uses (not the base disk, nor a point's own). Points
 * and disks hold room in the storage pool. Not to be run beside a torture run or a restore.
 */
export async function collectGarbage(ctx: Ctx, options: { dryRun?: boolean } = {}): Promise<Collected> {
  const { client } = ctx;
  const collected: Collected = { machines: [], points: [], disks: [] };
  for (const machine of await client.machine.list({ labels: { [L.app]: APP } })) {
    const labels = machine.labels ?? {};
    const restoring = labels[L.restoring] !== undefined && machine.phase !== "running";
    if (!labels[L.load] && !restoring) continue;
    collected.machines.push(`${machine.name ?? machine.id} (${machine.id})`);
    if (options.dryRun) continue;
    await client.machine.stop(machine.id, { force: true, wait: true }).catch(() => {});
    await client.machine.remove(machine.id, { disks: "all" }).catch((error: unknown) => ctx.log(`${machine.id} stays: ${String(error)}`));
  }
  const needed = await neededPoints(client);
  for (const entry of await history(client)) {
    if (!["branch", "torture", "bench"].includes(entry.kind) || entry.pinned || needed.has(entry.point.id)) continue;
    collected.points.push(`${entry.point.name ?? entry.point.id} (${entry.point.id})`);
    if (!options.dryRun) await removePoint(ctx, entry.point).catch((error: unknown) => ctx.log(`${entry.point.id} stays: ${String(error)}`));
  }
  for (const disk of await client.disk.list({ labels: { [L.app]: APP }, unused: true })) {
    if (disk.frozen || disk.labels?.[L.base] !== undefined) continue;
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
