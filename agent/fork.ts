// What makes a forked Postgres safe to use.
//
// A machine started from a point carries on from the instant of the capture: the postmaster, every backend, every
// open transaction and every lock is there, exactly as it was. That is what makes a branch hot. It also brings along
// what must not carry on in a second copy:
//
//   - Client sessions whose clients are gone. A client connected over the network talked to the parent's address; in
//     the fork nobody answers, so the backend waits for a client that never writes again, holding its locks and its
//     open transaction for as long as TCP keepalive allows (two hours by default). Their random number generators are
//     also the parent's, so the same session in both machines would draw the same "random" values.
//   - Logical replication subscriptions. The fork's apply worker would connect to the publisher with the parent's
//     slot name, and the two would fight over one slot.
//   - Replication slots. Nothing consumes them in a fork, so they hold WAL back until the disk fills.
//   - WAL archiving. The fork writes WAL segments with the parent's timeline and names: archived, they would overwrite
//     the parent's archive.
//   - Synchronous replication. A standby never connects to the fork, so every commit there would wait forever.
//
// New sessions are safe: the postmaster forks each backend afresh, and the backend seeds its generators from the
// kernel, whose pool the guest kernel reseeds when it learns it was forked.

import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { AgentConfig, CaptureMark, EndedSession, ForkReport } from "../shared/protocol.ts";

export type Connect = (database?: string) => Promise<pg.Client>;

export interface ForkInput {
  connect: Connect;
  /** The instant the hook was told of the fork: every session that began before it is inherited. */
  forkAt: Date;
  machine: string;
  from: string | null;
  mark: CaptureMark | null;
  db: string;
  options: Required<NonNullable<AgentConfig["fork"]>>;
  /** Whether the hook has answered already: steps that finish later are reported as deferred. */
  answered?: () => boolean;
}

export const forkDefaults: Required<NonNullable<AgentConfig["fork"]>> = {
  dropSlots: true,
  disableSubscriptions: true,
  neutraliseArchiving: true,
  dropSyncStandbys: true,
};

const quote = (client: pg.Client, name: string) => client.escapeIdentifier(name);
const literal = (client: pg.Client, value: string) => client.escapeLiteral(value);

async function inDatabase<T>(connect: Connect, database: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = await connect(database);
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

export async function makeForkSafe(input: ForkInput): Promise<ForkReport> {
  const started = performance.now();
  const report: ForkReport = {
    at: input.forkAt.toISOString(),
    machine: input.machine,
    from: input.from,
    mark: input.mark,
    lsn: null,
    ended: [],
    rolledBack: 0,
    subscriptionsDisabled: [],
    slotsDropped: [],
    settings: {},
    forkId: randomUUID(),
    tookMs: 0,
    deferred: [],
    done: false,
    errors: [],
  };

  const step = async (name: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      report.errors.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (input.answered?.()) report.deferred.push(name);
  };

  const main = await input.connect();
  try {
    // Settings first, and none of them in a transaction: with a synchronous standby named, every commit in the fork
    // waits for a standby that never connects, the agent's own included. ALTER SYSTEM writes a file and commits nothing.
    await step("settings", async () => {
      const current = async (name: string) => (await main.query<{ v: string }>(`SELECT current_setting($1, true) AS v`, [name])).rows[0]?.v ?? "";
      const set = async (name: string, value: string) => {
        await main.query(`ALTER SYSTEM SET ${name} = ${literal(main, value)}`);
        report.settings[name] = value;
      };
      if (input.options.dropSyncStandbys && (await current("synchronous_standby_names")) !== "") {
        await set("synchronous_standby_names", "");
      }
      if (input.options.neutraliseArchiving && (await current("archive_mode")) !== "off") {
        if ((await current("archive_library")) !== "") {
          await main.query(`ALTER SYSTEM RESET archive_library`);
          report.settings["archive_library"] = "";
        }
        // Run through the shell: segments are marked archived and recycled, and nothing reaches the parent's archive.
        await set("archive_command", "true");
      }
      await set("bp.db", input.db);
      await set("bp.fork_id", report.forkId);
      await set("bp.forked_at", report.at);
      await set("bp.forked_from", input.from ?? "");
      await set("bp.fork_lsn", input.mark?.lsn ?? "");
      await main.query(`SELECT pg_reload_conf()`);
    });

    // Subscriptions before sessions: once disabled, the launcher does not start their apply workers again when they are ended.
    if (input.options.disableSubscriptions) {
      await step("subscriptions", async () => {
        const { rows } = await main.query<{ subname: string; datname: string }>(
          `SELECT s.subname, d.datname FROM pg_subscription s JOIN pg_database d ON d.oid = s.subdbid WHERE s.subenabled`,
        );
        for (const row of rows) {
          await inDatabase(input.connect, row.datname, async (client) => {
            await client.query(`ALTER SUBSCRIPTION ${quote(client, row.subname)} DISABLE`);
            // Without a slot the subscription can be dropped in the branch without dropping the parent's slot on the publisher.
            await client.query(`ALTER SUBSCRIPTION ${quote(client, row.subname)} SET (slot_name = NONE)`);
          });
          report.subscriptionsDisabled.push(`${row.datname}.${row.subname}`);
        }
      });
    }

    await step("sessions", async () => {
      const { rows } = await main.query<{
        pid: number;
        usename: string | null;
        application_name: string | null;
        backend_type: string;
        state: string | null;
        in_transaction: boolean;
        client: string | null;
      }>(
        `SELECT pid, usename, application_name, backend_type, state,
                xact_start IS NOT NULL AS in_transaction, client_addr::text AS client,
                pg_terminate_backend(pid) AS signalled
           FROM pg_stat_activity
          WHERE pid <> pg_backend_pid()
            AND backend_start < $1
            AND (backend_type IN ('client backend', 'walsender') OR backend_type LIKE 'logical replication%')`,
        [input.forkAt],
      );
      report.ended = rows.map(
        (row): EndedSession => ({
          pid: row.pid,
          user: row.usename,
          application: row.application_name,
          backendType: row.backend_type,
          state: row.state,
          inTransaction: row.in_transaction,
          client: row.client,
        }),
      );
      report.rolledBack = rows.filter((row) => row.in_transaction).length;
      // A terminated backend aborts its transaction and releases its locks on its way out: wait until it has gone, so
      // the branch is handed over with none of them left.
      const pids = rows.map((row) => row.pid);
      const until = Date.now() + 2_000;
      while (pids.length > 0 && Date.now() < until) {
        const { rows: left } = await main.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE pid = ANY($1::int[])`, [pids]);
        if ((left[0]?.n ?? 0) === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    });

    if (input.options.dropSlots) {
      await step("slots", async () => {
        const { rows } = await main.query<{ slot_name: string; slot_type: string; database: string | null; active_pid: number | null }>(
          `SELECT slot_name, slot_type, database, active_pid FROM pg_replication_slots`,
        );
        for (const slot of rows) {
          if (slot.active_pid !== null) await main.query(`SELECT pg_terminate_backend($1, 1000)`, [slot.active_pid]);
          if (slot.slot_type === "logical" && slot.database !== null) {
            await inDatabase(input.connect, slot.database, (client) => client.query(`SELECT pg_drop_replication_slot($1)`, [slot.slot_name]));
          } else {
            await main.query(`SELECT pg_drop_replication_slot($1)`, [slot.slot_name]);
          }
          report.slotsDropped.push(slot.slot_name);
        }
      });
    }
    await step("lsn", async () => {
      report.lsn = (await main.query<{ lsn: string }>(`SELECT pg_current_wal_insert_lsn()::text AS lsn`)).rows[0]?.lsn ?? null;
    });
  } finally {
    await main.end().catch(() => {});
  }

  report.tookMs = Math.round(performance.now() - started);
  report.done = true;
  return report;
}
