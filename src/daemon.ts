// The controller loop. virtax hibernates on request and keeps points until asked to let them go; this decides when.
//
//   - every tick, each running database's agent is asked how Postgres is doing: an idle one is hibernated, and one
//     whose WAL has moved since its last point gets a new rolling point when its interval has passed;
//   - every minute, each database's rolling points are thinned by its retention tiers;
//   - the cluster's events are followed, so a wake (by a connection, by `bp wake`, by anyone) is seen at once and the
//     database is given its minimum time awake before it may sleep again.
//
// It also serves what it sees: a status page at /, the same as JSON at /state, and Prometheus metrics at /metrics.
// It keeps nothing on disk: what it remembers between ticks it can learn again from the cluster and the agents.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { MachineId } from "virtax";
import type { Status } from "../shared/protocol.ts";
import { decideIdle } from "./idle.ts";
import { capture, removePoint, type Ctx } from "./ops.ts";
import { expired, parseRetention } from "./retention.ts";
import { STATUS_PAGE } from "./status-page.ts";
import { databases, history, hostsOf, neededPoints, type Database, type History } from "./vx.ts";

export interface DaemonOptions {
  tickMs: number;
  retentionEveryMs: number;
  minAwakeMs: number;
  /** Serve the status page, /state and /metrics on this address, such as 127.0.0.1:9187. */
  metrics?: string;
  dryRun?: boolean;
}

/** How often a database's points and host are read again, besides after the daemon changes them. */
const SLOW_MS = 30_000;
const HISTORY_MS = 7 * 86_400_000;
const EVENTS = 100;

interface Seen {
  db: Database;
  status: Status | null;
  phase: string;
  awakeSince: number | null;
  asleepSince: number | null;
  lastPointAt: number | null;
  lastPointLsn: string | null;
  hibernations: number;
  wakes: number;
  points: number;
  expired: number;
  why: string;
  history: History[];
  host: string | null;
  readAt: number;
  forkTold: boolean;
}

export interface DatabaseView {
  name: string;
  parent: string | null;
  root: string;
  machine: string;
  phase: string;
  on: string;
  cpus: number;
  memory: number;
  made: number;
  from: string | null;
  idleAfterMs: number | null;
  everyMs: number | null;
  keep: string;
  pg: { up: boolean; lsn: string | null; ssl: boolean | null };
  sessions: number | null;
  activeQueries: number | null;
  idleForMs: number | null;
  cacheRatio: number | null;
  why: string;
  awakeSince: number | null;
  asleepSince: number | null;
  hibernations: number;
  wakes: number;
  points: number;
  expired: number;
  host: string | null;
  fork: { at: string; from: string | null; ended: number; rolledBack: number; tookMs: number } | null;
  history: { id: string; at: number; kind: string; lsn: string | null; pinned: boolean }[];
}

export interface DaemonEvent {
  at: number;
  db: string | null;
  text: string;
}

/** What /state answers, and the status page draws. */
export interface DaemonState {
  at: number;
  tickMs: number;
  minAwakeMs: number;
  dryRun: boolean;
  databases: DatabaseView[];
  events: DaemonEvent[];
}

export class Daemon {
  private readonly seen = new Map<string, Seen>();
  private readonly byMachine = new Map<MachineId, string>();
  private readonly events: DaemonEvent[] = [];
  private ticks = 0;
  private stopped = false;
  private server: Server | null = null;
  private readonly following = new AbortController();

  constructor(
    private readonly ctx: Ctx,
    private readonly options: DaemonOptions,
  ) {}

  async run(): Promise<void> {
    if (this.options.metrics) {
      const at = await this.serve(this.options.metrics);
      this.ctx.log(`status page on http://${at.address}:${at.port}/ (and /state, /metrics)`);
    }
    void this.follow();
    let lastRetention = 0;
    while (!this.stopped) {
      const started = Date.now();
      try {
        await this.tick();
        if (started - lastRetention >= this.options.retentionEveryMs) {
          await this.retain();
          lastRetention = started;
        }
      } catch (error) {
        this.ctx.log(`tick failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, this.options.tickMs - (Date.now() - started))));
    }
  }

  stop(): void {
    this.stopped = true;
    this.following.abort();
    this.server?.close();
  }

  /** Something worth telling: logged, and kept for the status page. */
  private event(db: string | null, text: string): void {
    this.events.push({ at: Date.now(), db, text });
    if (this.events.length > EVENTS) this.events.shift();
    this.ctx.log(db ? `${db}: ${text}` : text);
  }

  async tick(): Promise<void> {
    const all = await databases(this.ctx.client);
    const names = new Set(all.map((db) => db.name));
    for (const [name] of this.seen) {
      if (!names.has(name)) {
        this.seen.delete(name);
        this.event(name, "removed");
      }
    }
    if (this.ticks === 0) this.event(null, `watching ${all.length} database${all.length === 1 ? "" : "s"}`);
    // Every database is known before any is looked at: a new branch marks its parent's history to be read again.
    const seen = all.map((db) => this.track(db));
    await Promise.all(seen.map((one) => this.look(one)));
    this.ticks += 1;
  }

  private track(db: Database): Seen {
    let seen = this.seen.get(db.name);
    if (!seen) {
      seen = {
        db, status: null, phase: db.machine.phase, awakeSince: Date.now(), asleepSince: db.machine.phase === "hibernated" ? Date.now() : null,
        lastPointAt: null, lastPointLsn: null, hibernations: 0, wakes: 0, points: 0, expired: 0, why: "", history: [], host: null, readAt: 0,
        // A fork made before the daemon started is not news.
        forkTold: this.ticks === 0,
      };
      this.seen.set(db.name, seen);
      if (this.ticks > 0) this.event(db.name, db.parent ? `appeared: branch of ${db.parent}` : "appeared");
      // The point a branch started from is its parent's history.
      const parent = db.parent ? this.seen.get(db.parent) : undefined;
      if (parent) parent.readAt = 0;
    } else if (seen.db.machine.id !== db.machine.id) {
      this.event(db.name, `restored: now on ${db.machine.id}${db.from ? `, from ${db.from}` : ""}`);
      seen.forkTold = false;
      seen.readAt = 0;
    }
    seen.db = db;
    return seen;
  }

  private async look(seen: Seen): Promise<void> {
    const db = seen.db;
    this.byMachine.set(db.machine.id, db.name);
    const now = Date.now();
    if (seen.phase !== db.machine.phase) {
      if (db.machine.phase === "hibernated") seen.asleepSince ??= now;
      if (db.machine.phase === "running") seen.asleepSince = null;
    }
    seen.phase = db.machine.phase;
    if (now - seen.readAt >= SLOW_MS) await this.read(seen);
    if (db.machine.phase !== "running") {
      seen.status = null;
      seen.why = db.machine.phase === "hibernated" ? "asleep: a connection wakes it" : db.machine.phase;
      return;
    }
    seen.status = await this.ctx.agent.status(db.machine, 3_000).catch(() => null);
    const fork = seen.status?.fork;
    if (fork?.done && !seen.forkTold) {
      seen.forkTold = true;
      this.event(db.name, `fork made safe in ${fork.tookMs} ms: ${fork.ended.length} sessions ended, ${fork.rolledBack} transactions rolled back`);
    }

    if (db.everyMs !== null && seen.status?.pg.up) {
      if (seen.lastPointAt === null) {
        const last = seen.history.filter((entry) => entry.kind === "rolling").at(-1);
        seen.lastPointAt = last?.at ?? 0;
        seen.lastPointLsn = last?.lsn ?? null;
      }
      // A point only when something was written since the last one: an unchanged database needs none.
      if (now - seen.lastPointAt >= db.everyMs && seen.status.pg.lsn !== seen.lastPointLsn) {
        if (!this.options.dryRun) {
          const { history: point } = await capture(this.ctx, db, "rolling");
          seen.lastPointLsn = point.lsn ?? seen.status.pg.lsn ?? null;
          seen.points += 1;
          seen.history.push(point);
          this.event(db.name, `rolling point at ${point.lsn ?? "?"}`);
        }
        seen.lastPointAt = now;
      }
    }

    const decision = decideIdle({ status: seen.status, idleAfterMs: db.idleAfterMs, now, awakeSince: seen.awakeSince, minAwakeMs: this.options.minAwakeMs });
    seen.why = decision.hibernate ? `idle for ${Math.round(decision.idleForMs / 1000)}s` : decision.why;
    if (decision.hibernate) {
      if (this.options.dryRun) {
        this.event(db.name, `would hibernate: no client for ${Math.round(decision.idleForMs / 1000)}s`);
        return;
      }
      const started = performance.now();
      const arrival = await this.ctx.client.machine.hibernate(db.machine, { wait: true });
      if ("arrived" in arrival) {
        seen.hibernations += 1;
        seen.phase = "hibernated";
        seen.asleepSince = Date.now();
        seen.status = null;
        seen.why = "asleep: a connection wakes it";
        this.event(db.name, `hibernated in ${Math.round(performance.now() - started)} ms, after ${Math.round(decision.idleForMs / 1000)}s without a client`);
      } else if ("calledOff" in arrival) {
        this.event(db.name, `hibernation called off: ${arrival.why}`);
      }
    }
  }

  /** A database's points and host, read again now and then rather than every tick. */
  private async read(seen: Seen): Promise<void> {
    const since = Date.now() - HISTORY_MS;
    seen.history = (await history(this.ctx.client, seen.db.name).catch(() => seen.history)).filter((entry) => entry.at >= since).slice(-500);
    seen.host = (await hostsOf(this.ctx.client, seen.db.name).catch(() => []))[0]?.hostname ?? null;
    seen.readAt = Date.now();
  }

  async retain(): Promise<void> {
    const needed = await neededPoints(this.ctx.client);
    const now = Date.now();
    for (const db of await databases(this.ctx.client)) {
      const tiers = parseRetention(db.keep);
      const rolling = (await history(this.ctx.client, db.name)).filter((entry) => entry.kind === "rolling");
      const gone = new Set(expired(rolling.map((entry) => ({ id: entry.point.id, at: entry.at, pinned: entry.pinned, needed: needed.has(entry.point.id) })), tiers, now));
      for (const entry of rolling) {
        if (!gone.has(entry.point.id)) continue;
        if (!this.options.dryRun) await removePoint(this.ctx, entry.point);
        const seen = this.seen.get(db.name);
        if (seen) seen.expired += 1;
      }
      const seen = this.seen.get(db.name);
      if (seen && gone.size > 0) seen.readAt = 0;
      if (gone.size > 0) this.event(db.name, `${this.options.dryRun ? "would let go" : "let go"} of ${gone.size} rolling point${gone.size === 1 ? "" : "s"} (${db.keep})`);
    }
  }

  /** Follows the cluster's events: a database that wakes is awake from that moment, whoever woke it. */
  private async follow(): Promise<void> {
    while (!this.stopped) {
      try {
        for await (const event of this.ctx.client.events.watch({ signal: this.following.signal })) {
          if (event.what === "point-captured" || event.what === "point-removed" || event.what === "point-failed") {
            // Points taken or let go by anyone, a `bp` run elsewhere included: read that history again at the next tick.
            const owner = this.byMachine.get(event.of);
            const seen = owner ? this.seen.get(owner) : undefined;
            if (seen) seen.readAt = 0;
            continue;
          }
          if (event.what !== "machine-phase") continue;
          const name = this.byMachine.get(event.machine);
          const seen = name ? this.seen.get(name) : undefined;
          if (!name || !seen) continue;
          seen.phase = event.to;
          if (event.to === "running" && event.from === "hibernated") {
            const slept = seen.asleepSince === null ? null : Date.now() - seen.asleepSince;
            seen.awakeSince = Date.now();
            seen.asleepSince = null;
            seen.status = null;
            seen.why = "just woke";
            seen.wakes += 1;
            this.event(name, `woke${slept === null ? "" : ` after ${formatAgo(slept)} asleep`}`);
          }
        }
      } catch (error) {
        if (this.stopped) return;
        this.ctx.log(`events: ${error instanceof Error ? error.message : String(error)}; following again`);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    }
  }

  state(): DaemonState {
    const databases: DatabaseView[] = [...this.seen.values()].map(({ db, status, ...seen }) => ({
      name: db.name,
      parent: db.parent,
      root: db.root,
      machine: db.machine.id,
      phase: seen.phase,
      on: db.machine.on,
      cpus: db.machine.cpus,
      memory: db.machine.memory,
      made: db.made,
      from: db.from,
      idleAfterMs: db.idleAfterMs,
      everyMs: db.everyMs,
      keep: db.keep,
      pg: { up: status?.pg.up ?? false, lsn: status?.pg.lsn ?? null, ssl: status?.pg.ssl ?? null },
      sessions: status?.activity.clientSessions ?? null,
      activeQueries: status?.activity.activeQueries ?? null,
      idleForMs: status?.activity.idleForMs ?? null,
      cacheRatio: status?.cache.ratio ?? null,
      why: seen.why,
      awakeSince: seen.awakeSince,
      asleepSince: seen.asleepSince,
      hibernations: seen.hibernations,
      wakes: seen.wakes,
      points: seen.points,
      expired: seen.expired,
      host: seen.host,
      fork: status?.fork ? { at: status.fork.at, from: status.fork.from, ended: status.fork.ended.length, rolledBack: status.fork.rolledBack, tookMs: status.fork.tookMs } : null,
      history: seen.history.map((entry) => ({ id: entry.point.id, at: entry.at, kind: entry.kind, lsn: entry.lsn, pinned: entry.pinned })),
    }));
    return { at: Date.now(), tickMs: this.options.tickMs, minAwakeMs: this.options.minAwakeMs, dryRun: Boolean(this.options.dryRun), databases, events: [...this.events].reverse() };
  }

  /** What virtax's VMMs do not export per machine: what each database is doing, as Prometheus text. */
  metrics(): string {
    const lines: string[] = [];
    const family = (name: string, help: string, type: "gauge" | "counter", value: (seen: Seen) => number | undefined) => {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
      for (const [db, seen] of this.seen) {
        const measured = value(seen);
        if (measured !== undefined) lines.push(`${name}{db="${db}"} ${measured}`);
      }
    };
    family("bp_up", "1 when the database's Postgres answers its agent", "gauge", (seen) => (seen.status?.pg.up ? 1 : 0));
    family("bp_hibernated", "1 when the database's machine is hibernated", "gauge", (seen) => (seen.phase === "hibernated" ? 1 : 0));
    family("bp_client_sessions", "client sessions, the agent's own left out", "gauge", (seen) => seen.status?.activity.clientSessions);
    family("bp_active_queries", "client sessions running a query", "gauge", (seen) => seen.status?.activity.activeQueries);
    family("bp_idle_seconds", "seconds since the agent last saw a client session", "gauge", (seen) => (seen.status ? seen.status.activity.idleForMs / 1000 : undefined));
    family("bp_transactions_total", "transactions committed and rolled back", "counter", (seen) => seen.status?.activity.transactions);
    family("bp_cache_hit_ratio", "shared buffer hits over hits and reads", "gauge", (seen) => seen.status?.cache.ratio ?? undefined);
    family("bp_hibernations_total", "hibernations this controller asked for", "counter", (seen) => seen.hibernations);
    family("bp_wakes_total", "wakes this controller saw", "counter", (seen) => seen.wakes);
    family("bp_points_total", "rolling points this controller took", "counter", (seen) => seen.points);
    family("bp_points_expired_total", "rolling points this controller let go", "counter", (seen) => seen.expired);
    return `${lines.join("\n")}\n`;
  }

  /** Serves the status page at /, its data at /state and Prometheus metrics at /metrics. Read-only. */
  serve(address: string): Promise<AddressInfo> {
    const at = address.lastIndexOf(":");
    const host = at > 0 ? address.slice(0, at) : "127.0.0.1";
    const port = Number(address.slice(at + 1));
    this.server = createServer((request, response) => {
      const path = (request.url ?? "/").split("?")[0];
      if (request.method !== "GET") {
        response.writeHead(405, { allow: "GET" }).end();
      } else if (path === "/") {
        response.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(STATUS_PAGE);
      } else if (path === "/state") {
        response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(this.state()));
      } else if (path === "/metrics") {
        response.writeHead(200, { "content-type": "text/plain; version=0.0.4" }).end(this.metrics());
      } else {
        response.writeHead(404).end();
      }
    });
    const server = this.server;
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => resolve(server.address() as AddressInfo));
    });
  }
}

function formatAgo(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}
