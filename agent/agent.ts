// bp-agent: the guest service inside every Branchpoint database machine.
//
// virtax's init starts it with the machine, configures it with the database's name, and tells it of three moments:
// just before a capture, just after a start from a point (a fork, a restore), and just after a wake. Between those it
// samples Postgres's activity so the controller can tell an idle database from a busy one, and answers the
// controller's calls over the guest channel.

import { chownSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import type { GuestServiceContract, Hook } from "virtax";
import {
  AGENT_VERSION,
  METHODS,
  decode,
  encode,
  type AgentConfig,
  type CaptureMark,
  type ForkReport,
  type HookRecord,
  type ProbeRequest,
  type ProbeResult,
  type QueryRequest,
  type QueryResult,
  type Status,
  type StallsResult,
  type TlsRequest,
  type TlsResult,
} from "../shared/protocol.ts";
import { forkDefaults, makeForkSafe } from "./fork.ts";

/** init waits 5 s for each hook; the agent answers before that, and finishes anything left after. */
const HOOK_BUDGET_MS = 3_500;
const APPLICATION = "bp-agent";
const TICK_MS = 5;
const STALL_MS = 25;
const TLS_DIR = "/var/lib/postgresql/tls";

export interface AgentOptions {
  /** Overrides where Postgres is reached, for tests. */
  pg?: AgentConfig["pg"];
  log?: (line: string) => void;
}

interface Sample {
  at: number;
  clientSessions: number;
  activeQueries: number;
  idleInTransaction: number;
  transactions: number;
  hit: number;
  read: number;
}

export class Agent {
  config: AgentConfig | null = null;
  machine: string | null = null;
  private previousMachine: string | null = null;
  private client: pg.Client | null = null;
  private turn: Promise<unknown> = Promise.resolve();
  /** The database name last written to the bp.db setting. */
  private appliedDb: string | null = null;
  private connecting: Promise<pg.Client> | null = null;
  private readonly startedAt = Date.now();
  private lastSeenAt = Date.now();
  private sample: Sample | null = null;
  private sampleError: string | null = null;
  private sampler: ReturnType<typeof setInterval> | null = null;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private lastTick = Date.now();
  private stalls: { at: number; ms: number }[] = [];
  /** Transactions the agent ran itself, left out of the activity it reports. */
  private own = 0;
  lastCapture: CaptureMark | null = null;
  private captures = 0;
  fork: ForkReport | null = null;
  private wakes: { at: string; sleptMs: number | null }[] = [];
  private hooks: HookRecord[] = [];
  private readonly log: (line: string) => void;

  constructor(private readonly options: AgentOptions = {}) {
    this.log = options.log ?? ((line) => process.stderr.write(`bp-agent: ${line}\n`));
  }

  start(): void {
    this.ticker ??= setInterval(() => {
      const now = Date.now();
      const gap = now - this.lastTick - TICK_MS;
      if (gap > STALL_MS) {
        this.stalls.push({ at: now - gap, ms: gap });
        if (this.stalls.length > 256) this.stalls.shift();
      }
      this.lastTick = now;
    }, TICK_MS);
    this.ticker.unref?.();
    this.restartSampler();
  }

  async close(): Promise<void> {
    if (this.sampler) clearInterval(this.sampler);
    if (this.ticker) clearInterval(this.ticker);
    this.sampler = this.ticker = null;
    const client = this.client;
    this.client = null;
    await client?.end().catch(() => {});
  }

  contract(): GuestServiceContract {
    return {
      init: async ({ config, machine, why }) => this.init(config as unknown as AgentConfig | null, machine, why),
      hook: async ({ moment }) => this.hook(moment),
    };
  }

  methods(): Record<string, (request: Uint8Array) => Promise<Uint8Array>> {
    return {
      [METHODS.status]: async () => encode(await this.status()),
      [METHODS.probe]: async (request) => encode(await this.probe(decode<ProbeRequest>(request))),
      [METHODS.query]: async (request) => encode(await this.query(decode<QueryRequest>(request))),
      [METHODS.stalls]: async (request) => encode(this.stallsSince(decode<{ since?: string } | null>(request)?.since)),
      [METHODS.tls]: async (request) => encode(await this.tls(decode<TlsRequest>(request))),
    };
  }

  async init(config: AgentConfig | null, machine: string, why: "started" | "config-changed"): Promise<void> {
    // init configures a forked agent again, with its new machine's id, before it tells it of the start from the point.
    if (this.machine !== null && this.machine !== machine) this.previousMachine = this.machine;
    this.machine = machine;
    this.config = config ?? this.config;
    this.log(`configured (${why}) as ${this.config?.db ?? "?"} on ${machine}`);
    this.restartSampler();
    void this.applyIdentity();
  }

  /** Writes the database's Branchpoint name where every session can read it: current_setting('bp.db'). A branch is
   * configured with its own name only after it has started from the parent's point, so this follows the config. */
  private async applyIdentity(): Promise<void> {
    const db = this.config?.db;
    if (!db || db === this.appliedDb) return;
    try {
      const client = await this.pg();
      await this.run(client, `ALTER SYSTEM SET bp.db = ${client.escapeLiteral(db)}`);
      await this.run(client, `SELECT pg_reload_conf()`);
      this.appliedDb = db;
    } catch {
      // Postgres is not up yet: the sampler tries again.
    }
  }

  async hook(moment: Hook): Promise<void> {
    const started = performance.now();
    const record: HookRecord = { moment, at: new Date().toISOString(), tookMs: 0, ok: true };
    try {
      if (moment === "before-capture") await this.beforeCapture();
      else if (moment === "after-start-from-point") await this.afterStartFromPoint();
      else await this.afterWake();
    } catch (error) {
      record.ok = false;
      record.error = error instanceof Error ? error.message : String(error);
      this.log(`${moment} failed: ${record.error}`);
    } finally {
      record.tookMs = Math.round(performance.now() - started);
      this.hooks.push(record);
      if (this.hooks.length > 32) this.hooks.shift();
    }
  }

  private async beforeCapture(): Promise<void> {
    this.captures += 1;
    const client = await this.pg();
    // One statement, so it costs the capture one round trip on loopback.
    const { rows } = await this.run(client, `SELECT pg_current_wal_insert_lsn()::text AS lsn,
              (SELECT timeline_id FROM pg_control_checkpoint()) AS timeline,
              count(*) FILTER (WHERE backend_type = 'client backend' AND application_name <> $1)::int AS sessions,
              count(*) FILTER (WHERE backend_type = 'client backend' AND xact_start IS NOT NULL AND application_name <> $1)::int AS open
         FROM pg_stat_activity WHERE pid <> pg_backend_pid()`, [APPLICATION]);
    const row = rows[0] as { lsn: string; timeline: number | null; sessions: number; open: number };
    this.lastCapture = { at: new Date().toISOString(), lsn: row.lsn, timeline: row.timeline, clientSessions: row.sessions, openTransactions: row.open };
  }

  private async afterStartFromPoint(): Promise<void> {
    const forkAt = new Date();
    // Our own connection came along too: its backend is one of the parent's sessions. Let it go and take a new one.
    const inherited = this.client;
    this.client = null;
    this.connecting = null;
    // A query the parent had in flight on it came along too: the queue starts afresh rather than wait behind it.
    this.turn = Promise.resolve();
    inherited?.end().catch(() => {});
    this.stalls = [];
    this.lastSeenAt = Date.now();

    let answered = false;
    const work = makeForkSafe({
      connect: (database) => this.connect(database),
      forkAt,
      machine: this.machine ?? "",
      from: this.previousMachine,
      mark: this.lastCapture,
      db: this.config?.db ?? "",
      options: { ...forkDefaults, ...this.config?.fork },
      answered: () => answered,
    }).then(
      (report) => {
        this.fork = report;
        this.log(`fork made safe in ${report.tookMs} ms: ${report.ended.length} sessions ended, ${report.rolledBack} transactions rolled back`);
        return report;
      },
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.fork = {
          at: forkAt.toISOString(), machine: this.machine ?? "", from: this.previousMachine, mark: this.lastCapture, lsn: null,
          ended: [], rolledBack: 0, subscriptionsDisabled: [], slotsDropped: [], settings: {}, forkId: "", tookMs: 0,
          deferred: [], done: true, errors: [message],
        };
      },
    );
    // init gives the hook 5 s: answer within the budget, and let any step still running finish after the answer.
    await Promise.race([work, new Promise((resolve) => setTimeout(resolve, HOOK_BUDGET_MS))]);
    answered = true;
  }

  private async afterWake(): Promise<void> {
    const now = Date.now();
    const slept = this.sample ? now - this.sample.at : null;
    this.wakes.push({ at: new Date(now).toISOString(), sleptMs: slept });
    if (this.wakes.length > 32) this.wakes.shift();
    // A wake is activity: whoever woke the machine is about to use it.
    this.lastSeenAt = now;
    this.lastTick = now;
    this.stalls = [];
    this.restartSampler();
  }

  private restartSampler(): void {
    if (this.sampler) clearInterval(this.sampler);
    this.sampler = setInterval(() => void this.takeSample(), this.config?.sampleMs ?? 1_000);
    this.sampler.unref?.();
  }

  private async takeSample(): Promise<void> {
    try {
      const client = await this.pg();
      const { rows } = await this.run(client, `SELECT
            count(*) FILTER (WHERE backend_type IN ('client backend', 'walsender') AND application_name <> $1)::int AS sessions,
            count(*) FILTER (WHERE backend_type = 'client backend' AND state = 'active' AND application_name <> $1)::int AS active,
            count(*) FILTER (WHERE backend_type = 'client backend' AND state LIKE 'idle in transaction%' AND application_name <> $1)::int AS idle_tx,
            (SELECT coalesce(sum(xact_commit + xact_rollback), 0)::bigint FROM pg_stat_database) AS xacts,
            (SELECT coalesce(sum(blks_hit), 0)::bigint FROM pg_stat_database) AS hit,
            (SELECT coalesce(sum(blks_read), 0)::bigint FROM pg_stat_database) AS read
          FROM pg_stat_activity WHERE pid <> pg_backend_pid()`, [APPLICATION]);
      const row = rows[0] as { sessions: number; active: number; idle_tx: number; xacts: string; hit: string; read: string };
      const now = Date.now();
      this.sample = {
        at: now,
        clientSessions: row.sessions,
        activeQueries: row.active,
        idleInTransaction: row.idle_tx,
        transactions: Number(row.xacts) - this.own,
        hit: Number(row.hit),
        read: Number(row.read),
      };
      if (row.sessions > 0) this.lastSeenAt = now;
      this.sampleError = null;
      if (this.config?.db !== this.appliedDb) await this.applyIdentity();
    } catch (error) {
      this.sampleError = error instanceof Error ? error.message : String(error);
    }
  }

  async status(): Promise<Status> {
    const now = Date.now();
    const status: Status = {
      agent: { version: AGENT_VERSION, startedAt: new Date(this.startedAt).toISOString(), machine: this.machine, db: this.config?.db ?? null, pid: process.pid, uptimeMs: now - this.startedAt },
      pg: { up: false },
      activity: {
        clientSessions: this.sample?.clientSessions ?? 0,
        activeQueries: this.sample?.activeQueries ?? 0,
        idleInTransaction: this.sample?.idleInTransaction ?? 0,
        lastSeenAt: new Date(this.lastSeenAt).toISOString(),
        idleForMs: now - this.lastSeenAt,
        transactions: this.sample?.transactions ?? 0,
      },
      cache: { hit: this.sample?.hit ?? 0, read: this.sample?.read ?? 0, ratio: null },
      lastCapture: this.lastCapture,
      captures: this.captures,
      fork: this.fork,
      wakes: this.wakes,
      hooks: this.hooks,
    };
    const { hit, read } = status.cache;
    status.cache.ratio = hit + read > 0 ? hit / (hit + read) : null;
    try {
      const client = await this.pg();
      const { rows } = await this.run(client, `SELECT version() AS version, pg_postmaster_start_time() AS started,
             pg_is_in_recovery() AS recovery,
             CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn()::text ELSE pg_current_wal_lsn()::text END AS lsn,
             (SELECT system_identifier::text FROM pg_control_system()) AS system,
             current_setting('data_checksums') = 'on' AS checksums,
             current_setting('ssl') = 'on' AS ssl`);
      const row = rows[0] as { version: string; started: Date; recovery: boolean; lsn: string; system: string; checksums: boolean; ssl: boolean };
      status.pg = { up: true, version: row.version, startedAt: row.started.toISOString(), inRecovery: row.recovery, lsn: row.lsn, systemIdentifier: row.system, checksums: row.checksums, ssl: row.ssl };
    } catch (error) {
      status.pg = { up: false, error: error instanceof Error ? error.message : (this.sampleError ?? String(error)) };
    }
    return status;
  }

  async probe(request: ProbeRequest): Promise<ProbeResult> {
    if (!/^\s*(select|with|table|values)\b/i.test(request.sql)) throw new Error("a probe runs a query that only reads");
    // A connection of its own, so a long probe holds up neither the sampler nor a hook.
    const client = await this.connect(request.database);
    try {
      const started = performance.now();
      const { rows } = await this.run(client, `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${request.sql}`);
      const wallMs = performance.now() - started;
      const explained = (rows[0] as { "QUERY PLAN": unknown })["QUERY PLAN"];
      const plan = (typeof explained === "string" ? JSON.parse(explained) : explained) as { Plan: Record<string, number>; "Planning Time": number; "Execution Time": number }[];
      const top = plan[0]!;
      return {
        wallMs: round(wallMs),
        planningMs: round(top["Planning Time"]),
        executionMs: round(top["Execution Time"]),
        sharedHit: top.Plan["Shared Hit Blocks"] ?? 0,
        sharedRead: top.Plan["Shared Read Blocks"] ?? 0,
        rows: top.Plan["Actual Rows"] ?? 0,
      };
    } finally {
      await client.end().catch(() => {});
    }
  }

  async query(request: QueryRequest): Promise<QueryResult> {
    const client = await this.connect(request.database);
    try {
      const started = performance.now();
      const result = await this.run(client, request.sql, request.params);
      const last = Array.isArray(result) ? result.at(-1)! : result;
      return {
        command: last.command,
        rowCount: last.rowCount ?? 0,
        fields: last.fields?.map((field: pg.FieldDef) => field.name) ?? [],
        rows: last.rows as Record<string, unknown>[],
        ms: round(performance.now() - started),
      };
    } finally {
      await client.end().catch(() => {});
    }
  }

  stallsSince(since?: string): StallsResult {
    const from = since ? Date.parse(since) : 0;
    const gaps = this.stalls.filter((stall) => stall.at >= from);
    return {
      since: new Date(from).toISOString(),
      maxGapMs: gaps.reduce((most, gap) => Math.max(most, gap.ms), 0),
      gaps: gaps.map((gap) => ({ at: new Date(gap.at).toISOString(), ms: gap.ms })),
    };
  }

  /** Writes the server certificate and key as the postgres user and turns TLS on, so a pass-mode host can carry
   * direct-TLS connections to Postgres. Written to the database's disk, so branches carry it too. */
  async tls(request: TlsRequest): Promise<TlsResult> {
    const owner = postgresUser();
    mkdirSync(TLS_DIR, { recursive: true, mode: 0o700 });
    const certificate = `${TLS_DIR}/server.crt`;
    const key = `${TLS_DIR}/server.key`;
    writeFileSync(certificate, request.certificate, { mode: 0o644 });
    writeFileSync(key, request.key, { mode: 0o600 });
    if (owner) for (const path of [TLS_DIR, certificate, key]) chownSync(path, owner.uid, owner.gid);
    const client = await this.pg();
    await this.run(client, `ALTER SYSTEM SET ssl_cert_file = ${client.escapeLiteral(certificate)}`);
    await this.run(client, `ALTER SYSTEM SET ssl_key_file = ${client.escapeLiteral(key)}`);
    await this.run(client, `ALTER SYSTEM SET ssl = on`);
    await this.run(client, `SELECT pg_reload_conf()`);
    // The postmaster reloads in the background: a new session sees the outcome.
    let ssl = false;
    for (let tries = 0; tries < 50 && !ssl; tries += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const fresh = await this.connect();
      try {
        ssl = (await fresh.query<{ ssl: string }>(`SELECT current_setting('ssl') AS ssl`)).rows[0]?.ssl === "on";
      } finally {
        await fresh.end().catch(() => {});
      }
    }
    return { ssl, wrote: [certificate, key] };
  }

  private async run(client: pg.Client, sql: string, params?: unknown[]): Promise<pg.QueryResult> {
    this.own += 1;
    try {
      if (client !== this.client) return await client.query(sql, params);
      // One query at a time on the shared connection: the sampler, the hooks and the controller's calls take turns.
      // One that does not answer would hold every later one up, so after a while its connection is dropped.
      const turn = this.turn.then(() => answerWithin(client.query(sql, params), SHARED_QUERY_MS, () => this.drop(client)));
      this.turn = turn.catch(() => {});
      return await turn;
    } catch (error) {
      // A broken connection is dropped, and the next call takes a new one.
      if (client === this.client && isConnectionError(error)) this.drop(client);
      throw error;
    }
  }

  private drop(client: pg.Client): void {
    if (this.client === client) {
      this.client = null;
      this.connecting = null;
      this.turn = Promise.resolve();
    }
    client.end().catch(() => {});
  }

  /** The agent's own long-lived connection to the default database. */
  private async pg(): Promise<pg.Client> {
    if (this.client) return this.client;
    this.connecting ??= this.connect().then(
      (client) => {
        this.client = client;
        client.on("error", () => {
          if (this.client === client) {
            this.client = null;
            this.connecting = null;
          }
        });
        return client;
      },
      (error: unknown) => {
        this.connecting = null;
        throw error;
      },
    );
    return this.connecting;
  }

  async connect(database?: string): Promise<pg.Client> {
    const at = { ...this.config?.pg, ...this.options.pg };
    const client = new pg.Client({
      host: at.host ?? "127.0.0.1",
      port: at.port ?? 5432,
      user: at.user ?? "postgres",
      database: database ?? at.database ?? "postgres",
      application_name: APPLICATION,
      // The agent's own commits never wait for a standby: a fork may name one that will never connect.
      options: "-c synchronous_commit=local",
      connectionTimeoutMillis: 3_000,
      statement_timeout: 30_000,
    });
    client.on("error", () => {});
    await client.connect();
    return client;
  }
}

/** The longest a query on the shared connection may take before the connection is given up: the server cancels a
 * statement after 30 s (statement_timeout), so this is for a connection that answers nothing at all. */
const SHARED_QUERY_MS = 35_000;

function answerWithin<T>(work: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      onTimeout();
      reject(new Error(`no answer from Postgres within ${ms / 1000} s: the connection was given up`));
    }, ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function isConnectionError(error: unknown): boolean {
  const code = (error as { code?: string }).code ?? "";
  return /^(ECONNRESET|ECONNREFUSED|EPIPE|57P0[123]|08\d{3})$/.test(code) || /Connection terminated|not queryable/i.test(String(error));
}

function postgresUser(): { uid: number; gid: number } | null {
  try {
    const line = readFileSync("/etc/passwd", "utf8").split("\n").find((entry) => entry.startsWith("postgres:"));
    const [, , uid, gid] = line?.split(":") ?? [];
    return uid && gid ? { uid: Number(uid), gid: Number(gid) } : null;
  } catch {
    return null;
  }
}
