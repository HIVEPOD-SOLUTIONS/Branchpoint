// The controller loop. virtax hibernates on request and keeps points until asked to let them go; this decides when.
//
//   - every tick, each running database's agent is asked how Postgres is doing: an idle one is hibernated, and one
//     whose WAL has moved since its last point gets a new rolling point when its interval has passed;
//   - every minute, each database's rolling points are thinned by its retention tiers;
//   - the cluster's events are followed, so a wake (by a connection, by `bp wake`, by anyone) is seen at once and the
//     database is given its minimum time awake before it may sleep again.
//
// It keeps nothing on disk: what it remembers between ticks it can learn again from the cluster and the agents.

import { createServer, type Server } from "node:http";
import type { MachineId } from "virtax";
import type { Status } from "../shared/protocol.ts";
import { decideIdle } from "./idle.ts";
import { capture, removePoint, type Ctx } from "./ops.ts";
import { expired, parseRetention } from "./retention.ts";
import { databases, history, neededPoints, type Database } from "./vx.ts";

export interface DaemonOptions {
  tickMs: number;
  retentionEveryMs: number;
  minAwakeMs: number;
  /** Serve Prometheus metrics on this address, such as 127.0.0.1:9187. */
  metrics?: string;
  dryRun?: boolean;
}

interface Seen {
  status: Status | null;
  phase: string;
  awakeSince: number | null;
  lastPointAt: number | null;
  lastPointLsn: string | null;
  hibernations: number;
  wakes: number;
  points: number;
  expired: number;
  why: string;
}

export class Daemon {
  private readonly seen = new Map<string, Seen>();
  private readonly byMachine = new Map<MachineId, string>();
  private stopped = false;
  private server: Server | null = null;
  private readonly events = new AbortController();

  constructor(
    private readonly ctx: Ctx,
    private readonly options: DaemonOptions,
  ) {}

  async run(): Promise<void> {
    if (this.options.metrics) this.serveMetrics(this.options.metrics);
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
    this.events.abort();
    this.server?.close();
  }

  private state(name: string): Seen {
    let seen = this.seen.get(name);
    if (!seen) {
      seen = { status: null, phase: "?", awakeSince: Date.now(), lastPointAt: null, lastPointLsn: null, hibernations: 0, wakes: 0, points: 0, expired: 0, why: "" };
      this.seen.set(name, seen);
    }
    return seen;
  }

  async tick(): Promise<void> {
    const all = await databases(this.ctx.client);
    const names = new Set(all.map((db) => db.name));
    for (const name of this.seen.keys()) if (!names.has(name)) this.seen.delete(name);
    await Promise.all(all.map((db) => this.look(db)));
  }

  private async look(db: Database): Promise<void> {
    this.byMachine.set(db.machine.id, db.name);
    const seen = this.state(db.name);
    seen.phase = db.machine.phase;
    if (db.machine.phase !== "running") {
      seen.status = null;
      return;
    }
    seen.status = await this.ctx.agent.status(db.machine, 3_000).catch(() => null);
    const now = Date.now();

    if (db.everyMs !== null && seen.status?.pg.up) {
      if (seen.lastPointAt === null) {
        const last = (await history(this.ctx.client, db.name)).filter((entry) => entry.kind === "rolling").at(-1);
        seen.lastPointAt = last?.at ?? 0;
        seen.lastPointLsn = last?.lsn ?? null;
      }
      // A point only when something was written since the last one: an unchanged database needs none.
      if (now - seen.lastPointAt >= db.everyMs && seen.status.pg.lsn !== seen.lastPointLsn) {
        if (!this.options.dryRun) {
          const { history: point } = await capture(this.ctx, db, "rolling");
          seen.lastPointLsn = point.lsn ?? seen.status.pg.lsn ?? null;
          seen.points += 1;
          this.ctx.log(`${db.name}: rolling point ${point.point.id} at ${point.lsn ?? "?"}`);
        }
        seen.lastPointAt = now;
      }
    }

    const decision = decideIdle({ status: seen.status, idleAfterMs: db.idleAfterMs, now, awakeSince: seen.awakeSince, minAwakeMs: this.options.minAwakeMs });
    seen.why = decision.hibernate ? `idle for ${Math.round(decision.idleForMs / 1000)}s` : decision.why;
    if (decision.hibernate) {
      this.ctx.log(`${db.name}: no client for ${Math.round(decision.idleForMs / 1000)}s, hibernating`);
      if (!this.options.dryRun) {
        const started = performance.now();
        const arrival = await this.ctx.client.machine.hibernate(db.machine, { wait: true });
        if ("arrived" in arrival) {
          seen.hibernations += 1;
          seen.phase = "hibernated";
          this.ctx.log(`${db.name}: hibernated in ${Math.round(performance.now() - started)} ms`);
        } else if ("calledOff" in arrival) {
          this.ctx.log(`${db.name}: hibernation called off: ${arrival.why}`);
        }
      }
    }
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
        this.state(db.name).expired += 1;
      }
      if (gone.size > 0) this.ctx.log(`${db.name}: let go of ${gone.size} rolling point${gone.size === 1 ? "" : "s"}`);
    }
  }

  /** Follows the cluster's events: a database that wakes is awake from that moment, whoever woke it. */
  private async follow(): Promise<void> {
    while (!this.stopped) {
      try {
        for await (const event of this.ctx.client.events.watch({ signal: this.events.signal })) {
          if (event.what !== "machine-phase") continue;
          const name = this.byMachine.get(event.machine);
          if (!name) continue;
          const seen = this.state(name);
          seen.phase = event.to;
          if (event.to === "running" && event.from === "hibernated") {
            seen.awakeSince = Date.now();
            seen.wakes += 1;
            this.ctx.log(`${name}: woke`);
          }
        }
      } catch (error) {
        if (this.stopped) return;
        this.ctx.log(`events: ${error instanceof Error ? error.message : String(error)}; following again`);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    }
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

  snapshot(): Record<string, Omit<Seen, "status"> & { sessions: number | null; idleForMs: number | null }> {
    const out: Record<string, Omit<Seen, "status"> & { sessions: number | null; idleForMs: number | null }> = {};
    for (const [name, { status, ...rest }] of this.seen) out[name] = { ...rest, sessions: status?.activity.clientSessions ?? null, idleForMs: status?.activity.idleForMs ?? null };
    return out;
  }

  private serveMetrics(address: string): void {
    const at = address.lastIndexOf(":");
    const host = at > 0 ? address.slice(0, at) : "127.0.0.1";
    const port = Number(address.slice(at + 1));
    this.server = createServer((request, response) => {
      if (request.url === "/metrics") {
        response.writeHead(200, { "content-type": "text/plain; version=0.0.4" }).end(this.metrics());
      } else if (request.url === "/state") {
        response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(this.snapshot(), null, 2));
      } else {
        response.writeHead(404).end();
      }
    }).listen(port, host);
    this.ctx.log(`metrics on http://${host}:${port}/metrics`);
  }
}
