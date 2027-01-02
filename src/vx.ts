// Branchpoint's view of virtax. A database is a machine with Branchpoint's labels; a database's history is the points
// with its labels. Branchpoint keeps no state of its own, so any number of `bp` processes see the same thing, and a
// controller that restarts has lost nothing.

import { hostname } from "node:os";
import { connect, failed, type Client, type Disk, type Host, type Machine, type OciMachine, type OciResume, type Point } from "virtax";
import type { Config } from "./config.ts";
import { parseDuration } from "./units.ts";

export const APP = "branchpoint";
/** The name of the net every database machine has, on the network `bp init` made. */
export const NET = "eth0";

export const L = {
  app: "bp-app",
  db: "bp-db",
  parent: "bp-parent",
  root: "bp-root",
  from: "bp-from",
  made: "bp-made",
  idle: "bp-idle",
  every: "bp-every",
  keep: "bp-keep",
  restoring: "bp-restoring",
  /** On the machine pgbench runs in for `bp torture`: the database it loads. */
  load: "bp-load",
  kind: "bp-kind",
  at: "bp-at",
  lsn: "bp-lsn",
  pin: "bp-pin",
  base: "bp-base",
  /** On what a `bp` makes in steps: which process, on which computer (see `ownerLabel`). A machine carries it until the
   * step that commits it; a disk or a point keeps it, and `bp gc` leaves it alone while that process runs. */
  owner: "bp-owner",
  /** On a database's machine: how many restores it is from the first. The highest is the database. */
  gen: "bp-gen",
} as const;

export type PointKind = "rolling" | "manual" | "branch" | "pre-restore" | "torture" | "bench";

export interface Database {
  name: string;
  machine: OciMachine;
  parent: string | null;
  /** The database at the root of this one's family: its Postgres password's secret store is the root's. */
  root: string;
  /** The point it was started from, for a branch or a restore. */
  from: string | null;
  made: number;
  idleAfterMs: number | null;
  everyMs: number | null;
  keep: string;
  /** Restores since it was made: of two machines of one database, the one with the higher is the database. */
  gen: number;
  /** Set while a `bp branch` is still making it: the branch is not the database's until that is gone. */
  owner: string | null;
}

export interface History {
  point: Point;
  db: string;
  kind: PointKind;
  at: number;
  lsn: string | null;
  pinned: boolean;
}

export async function open(config: Config): Promise<Client> {
  return connect({ ...(config.api ? { endpoint: config.api } : {}), ...(config.apiKey ? { apiKey: config.apiKey } : {}) });
}

export function validName(name: string): string {
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(name) || name.endsWith("-")) {
    throw new Error(`"${name}" cannot be a database's name: lower-case letters, digits and hyphens, starting with a letter, at most 40`);
  }
  return name;
}

export const machineName = (db: string) => `bp-${db}`;

/** Label values stay within what a DNS label allows, to be safe with any build of the control plane. */
export const lsnLabel = (lsn: string) => lsn.replace("/", "-");
export const lsnFromLabel = (label: string | undefined) => (label ? label.replace("-", "/") : null);
export const label = (text: string) => text.toLowerCase().replace(/[^a-z0-9.-]+/g, "-").slice(0, 63);

const stamp = (at: number) => new Date(at).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "z").toLowerCase();
export const pointName = (db: string, kind: PointKind, at: number) => `bp-${db}-${kind}-${stamp(at)}`;

export function toDatabase(machine: Machine): Database | null {
  const labels = machine.labels ?? {};
  const name = labels[L.db];
  if (machine.kind !== "oci" || labels[L.app] !== APP || !name) return null;
  const duration = (text: string | undefined) => (text === undefined ? null : parseDuration(text));
  return {
    name,
    machine,
    parent: labels[L.parent] || null,
    root: labels[L.root] || name,
    from: labels[L.from] || null,
    made: Number(labels[L.made] ?? 0),
    idleAfterMs: duration(labels[L.idle]),
    everyMs: duration(labels[L.every]),
    keep: labels[L.keep] ?? "60m,24h,7d",
    gen: Number(labels[L.gen] ?? 0),
    owner: labels[L.owner] || null,
  };
}

/** Of a database's machines, the one that is the database: the highest generation, then the newest. A restore makes
 * its machine the database by giving it the database's name with a generation one higher (its commit); until the old
 * machine is retired, both carry the name. */
export const currentFirst = (a: Database, b: Database) => b.gen - a.gen || b.made - a.made;

export async function databases(client: Client): Promise<Database[]> {
  const machines = await client.machine.list({ labels: { [L.app]: APP } });
  const byName = new Map<string, Database>();
  for (const db of machines.map(toDatabase).filter((db): db is Database => db !== null).sort(currentFirst)) {
    if (!byName.has(db.name)) byName.set(db.name, db);
  }
  return [...byName.values()].sort((a, b) => a.made - b.made);
}

/** Every machine that carries a database's name: one, but for a restore between its commit and its end. */
export async function machinesOf(client: Client, name: string): Promise<Database[]> {
  const found = (await client.machine.list({ labels: { [L.app]: APP, [L.db]: name } })).map(toDatabase).filter((db): db is Database => db?.name === name);
  return found.sort(currentFirst);
}

export async function database(client: Client, name: string): Promise<Database> {
  const [found] = await machinesOf(client, name);
  if (!found) throw new Error(`there is no database named ${name}: \`bp list\` shows them`);
  return found;
}

// --- owners ---------------------------------------------------------------------------------------------------------
//
// What a `bp` makes in steps (a branch's point, disk and machine; a restore's disk and machine) carries its owner until
// the step that commits it. `bp gc` takes what an owner left behind, and never what a running `bp` is still making.

const here = () => label(hostname()).slice(0, 40);

/** This process: `<computer>.<pid>.<when it started, base 36>`. */
export const ownerLabel = (pid: number = process.pid, at: number = Date.now()): string => `${here()}.${pid}.${at.toString(36)}`;

/** An owner on another computer cannot be asked whether it still runs: after this long it is taken as gone. */
export const FOREIGN_OWNER_MS = 6 * 3_600_000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether the `bp` that owns something has gone: a process of this computer that runs no more, or an owner elsewhere
 * older than FOREIGN_OWNER_MS. Something with no owner has none to wait for. */
export function ownerGone(owner: string | null | undefined, now: number = Date.now()): boolean {
  if (!owner) return true;
  const parts = owner.split(".");
  const at = parseInt(parts.pop() ?? "", 36);
  const pid = Number(parts.pop());
  const computer = parts.join(".");
  if (!Number.isInteger(pid) || Number.isNaN(at)) return true;
  if (computer === here()) return pid === process.pid ? false : !alive(pid);
  return now - at > FOREIGN_OWNER_MS;
}

export async function exists(client: Client, name: string): Promise<boolean> {
  return (await client.machine.list({ labels: { [L.app]: APP, [L.db]: name } })).length > 0;
}

export function toHistory(point: Point): History | null {
  const labels = point.labels ?? {};
  if (labels[L.app] !== APP || !labels[L.db]) return null;
  return {
    point,
    db: labels[L.db]!,
    kind: (labels[L.kind] ?? "manual") as PointKind,
    at: Number(labels[L.at] ?? 0),
    lsn: lsnFromLabel(labels[L.lsn]),
    pinned: labels[L.pin] === "true",
  };
}

/** A database's points, oldest first. */
export async function history(client: Client, db?: string): Promise<History[]> {
  const points = await client.point.list({ labels: { [L.app]: APP, ...(db ? { [L.db]: db } : {}) } });
  return points.map(toHistory).filter((entry): entry is History => entry !== null && (db === undefined || entry.db === db)).sort((a, b) => a.at - b.at);
}

/** Points that machines were started from and still run on: they are not let go while those machines exist. */
export async function neededPoints(client: Client): Promise<Set<string>> {
  const machines = await client.machine.list({ labels: { [L.app]: APP } });
  return new Set(machines.map((machine) => machine.labels?.[L.from]).filter((id): id is string => Boolean(id)));
}

/** Replaces some labels and keeps the others: an update gives the thing its whole description. */
export async function relabel<T extends Machine | Point>(
  client: Client,
  thing: T,
  changes: Record<string, string | undefined>,
  name?: string,
): Promise<T> {
  const labels: Record<string, string> = { ...thing.labels };
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) delete labels[key];
    else labels[key] = value;
  }
  const described = { name: name ?? thing.name, labels, tags: thing.tags ?? [] };
  return (thing.id.startsWith("pnt_") ? client.point.update(thing.id as Point["id"], described) : client.machine.update(thing.id as Machine["id"], described)) as Promise<T>;
}

/** How long Branchpoint waits for virtax, whose own waits have no limit: a machine to run, a disk or a point to be ready. */
export const WAIT_MS = 180_000;

/** How often a wait looks whether what it waits for can still happen. */
const LOOK_MS = 500;

/** Waits until a machine runs, at most `ms`. When it gives up, it says what virtax says of the machine: its phase,
 * why it waits (no room on a worker, say), or why a start was called off. It gives up at once when nothing will start
 * the machine any more: it is wanted stopped (someone stopped it), or its start was called off. */
export async function runningWithin<T extends Machine>(client: Client, machine: T, ms = WAIT_MS): Promise<T> {
  const limit = AbortSignal.timeout(ms);
  const hopeless = new AbortController();
  const signal = AbortSignal.any([limit, hopeless.signal]);
  const since = Date.now();
  void (async () => {
    while (!signal.aborted) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, LOOK_MS);
        signal.addEventListener("abort", () => (clearTimeout(timer), resolve(null)), { once: true });
      });
      if (signal.aborted) return;
      const now = await client.machine.get(machine.id).catch(() => null);
      if (now?.wanted === "stopped") hopeless.abort(`it was stopped while it started (it is ${now.phase})`);
      else if (now?.calledOff?.doing === "start" && now.calledOff.at.getTime() >= since - 1_000) hopeless.abort(`its start was called off: ${now.calledOff.why}`);
    }
  })();
  try {
    return (await client.machine.until(machine, "running", { signal })) as T;
  } catch (error) {
    if (hopeless.signal.aborted) throw new Error(`${machine.name ?? machine.id} will not run: ${String(hopeless.signal.reason)}`);
    if (!limit.aborted) throw error;
    const now = await client.machine.get(machine.id).catch(() => null);
    const said = now ? `: it is ${now.phase}${now.waiting ? `, ${now.waiting}` : ""}${now.calledOff ? `; its ${now.calledOff.doing} was called off: ${now.calledOff.why}` : ""}` : "";
    throw new Error(`${machine.name ?? machine.id} did not run within ${Math.round(ms / 1000)} s${said}`);
  } finally {
    hopeless.abort("done");
  }
}

/**
 * A copy of a point's boot disk. It is asked for at once: on the worker the point was taken on, the point can start
 * machines before all of it is in the pool. When the cluster wants the point whole first ("it is still being made"),
 * the point is waited for and the copy asked for again.
 */
export async function copyBootDisk(client: Client, point: Point, name: string, labels: Record<string, string>): Promise<Disk> {
  const boot = point.disks["boot"];
  if (!boot) throw new Error(`${point.id} has no boot disk`);
  const signal = AbortSignal.timeout(WAIT_MS);
  const limited = async <R>(work: () => Promise<R>): Promise<R> => {
    try {
      return await work();
    } catch (error) {
      if (!signal.aborted) throw error;
      const now = await client.point.get(point.id).catch(() => null);
      throw new Error(`the copy of ${point.id}'s disk was not ready within ${WAIT_MS / 1000} s${now ? `: the point is ${now.failed ? `failed, ${now.failed}` : now.ready ? "ready" : "still being kept"}` : ""}`);
    }
  };
  try {
    return await limited(() => client.disk.copy(boot, { name, labels }, { wait: true, signal }));
  } catch (error) {
    if (!failed(error, "conflict")) throw error;
    await limited(() => client.waitForReady(point, { signal }));
    return limited(() => client.disk.copy(boot, { name, labels }, { wait: true, signal }));
  }
}

/** What a machine is made from to carry on from a point: a copy of the point's boot disk, and the point. */
export async function resumeFrom(client: Client, point: Point, name: string, labels: Record<string, string>): Promise<OciResume> {
  if (point.kind !== "oci") throw new Error(`${point.id} is not of an oci machine`);
  const disk = await copyBootDisk(client, point, name, labels);
  return { kind: "oci", disk: disk.id, point: point.id };
}

/** The disk every new database's boot disk is copied from: the image, made into a disk once. */
export async function baseDisk(client: Client, image: string): Promise<Disk> {
  const key = label(image);
  const made = (await client.disk.list({ labels: { [L.app]: APP, [L.base]: key } })).find((disk) => !disk.doubtful);
  if (made) return made.ready ? made : client.waitForReady(made);
  return client.disk.fromImage(image, { name: `bp-base-${key}`.slice(0, 128), labels: { [L.app]: APP, [L.base]: key } }, { wait: true });
}

export async function hostsOf(client: Client, name: string): Promise<Host[]> {
  return client.host.list({ labels: { [L.app]: APP, [L.db]: name } });
}

/** Waits until a database's agent answers what `ready` asks of it. The agent starts with the machine, and Postgres
 * after it: on a first boot initdb runs first. */
export async function until<T>(what: string, attempt: () => Promise<T | undefined>, timeoutMs: number, everyMs = 100): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  for (;;) {
    try {
      const value = await attempt();
      if (value !== undefined) return value;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${last ? `: ${last instanceof Error ? last.message : String(last)}` : ""}`);
    await new Promise((resolve) => setTimeout(resolve, everyMs));
  }
}
