// A virtax control plane for the controller's tests: the SDK's own fake (`virtax/testing`), which answers at the wire
// as control does, with an agent simulated behind its guest channel (`Inside.Call`). The fake knows one guest
// service, "metrics", so the tests name the agent's service so.

import * as grpc from "@grpc/grpc-js";
import { connect, type Client } from "virtax";
import { control, type Control, type FakeExec } from "virtax/testing";
import { METHODS, decode, type ForkReport, type QueryRequest, type Status } from "../../shared/protocol.ts";

export interface SimAgent {
  sessions: number;
  idleForMs: number;
  lsn: string;
  pgUp: boolean;
  calls: string[];
  queries: string[];
  configured: string | null;
  /** How long after the capture call answers the hook runs and the capture is counted: virtax's worker runs
   * before-capture once the cluster has agreed, after the call has answered. */
  markDelayMs: number;
  /** Each capture as the agent knows it: when it was first seen, and the WAL mark its hook took. */
  captured: Map<string, { seenAt: number; lsn: string | null; counted: boolean }>;
}

type W = Record<string, any>;

/** Faults the simulated agents show when asked to. */
export interface SimFaults {
  /** What every fork reports went wrong making it safe: a branch or a restore must then not be handed over. */
  forkErrors: string[];
}

export interface Sim {
  control: Control;
  faults: SimFaults;
  client: Client;
  /** A new connection: under Bun, one connection stalls once 64 KiB of answers have come over it (Bun's HTTP/2
   * client gives no flow-control credit back), so each test takes its own. */
  fresh(): Promise<Client>;
  agents: Map<string, SimAgent>;
  /** Every command run in a machine (exec and spawn), in order. */
  execs: FakeExec[];
  agent(machine: string): SimAgent;
  close(): Promise<void>;
}

const encoder = new TextEncoder();

/** The fake control plane with the simulated agent behind it. `at` binds it where a separate process can reach it,
 * such as 127.0.0.1:7400 for `bp` run against it (scripts/fake-cluster.ts). */
export async function simControl(at: { address?: string; port?: number; dial?: boolean; lively?: boolean } = {}): Promise<Pick<Sim, "control" | "agents" | "agent" | "execs" | "faults">> {
  const { lively, ...bind } = at;
  const agents = new Map<string, SimAgent>();
  const faults: SimFaults = { forkErrors: [] };
  // The fault tests' marks table, as Postgres would keep it: a machine started from a point has the marks its source
  // had when the point was taken (those written before the point existed), then its own.
  const marks = new Map<string, { round: number; what: string; points: Set<string> }[]>();
  const marksOf = (machineId: string): { round: number; what: string; points: Set<string> }[] => {
    const machine: W | undefined = ctl.state["machines"].get(machineId);
    const from: string | undefined = machine?.["described"]?.["labels"]?.["bp-from"] ?? machine?.["labels"]?.["bp-from"];
    const point: W | undefined = from ? (ctl.state["points"] as Map<string, W>).get(from) : undefined;
    const inherited = point && point["of"] !== machineId ? marksOf(point["of"]).filter((each) => !each.points.has(from!)) : [];
    return [...inherited, ...(marks.get(machineId) ?? [])];
  };
  const agent = (machine: string) => {
    let found = agents.get(machine);
    if (!found) {
      found = { sessions: 0, idleForMs: 0, lsn: "0/1000000", pgUp: true, calls: [], queries: [], configured: null, markDelayMs: 0, captured: new Map() };
      agents.set(machine, found);
    }
    return found;
  };
  let ctl: Control;
  const execs: FakeExec[] = [];

  const answer = (machineId: string, method: string, request: Uint8Array): unknown => {
    const state = agent(machineId);
    state.calls.push(method);
    const machine: W = ctl.state["machines"].get(machineId);
    const labels: Record<string, string> = machine?.["described"]?.["labels"] ?? machine?.["labels"] ?? {};
    switch (method) {
      case METHODS.status: {
        const now = Date.now();
        if (lively) live(state, machineId, labels["bp-db"] ?? "", now);
        // A capture counts, with the mark of the WAL at that moment, once its hook has run.
        for (const point of (ctl.state["points"] as Map<string, W>).values()) {
          if (point["of"] === machineId && !state.captured.has(point["id"])) state.captured.set(point["id"], { seenAt: now, lsn: null, counted: false });
        }
        let captures = 0;
        let lastCapture: Status["lastCapture"] = null;
        for (const mark of state.captured.values()) {
          // Once counted, always counted: the agent's count of captures only goes up.
          if (!mark.counted && now - mark.seenAt < state.markDelayMs) continue;
          mark.counted = true;
          mark.lsn ??= state.lsn;
          captures += 1;
          lastCapture = { at: new Date(mark.seenAt).toISOString(), lsn: mark.lsn, timeline: 1, clientSessions: state.sessions, openTransactions: 0 };
        }
        const fork: ForkReport | null = labels["bp-from"]
          ? {
              at: new Date(now).toISOString(), machine: machineId, from: "mch_parent", mark: { at: new Date(now).toISOString(), lsn: state.lsn, timeline: 1, clientSessions: 2, openTransactions: 1 },
              lsn: state.lsn, ended: [{ pid: 101, user: "postgres", application: "pgbench", backendType: "client backend", state: "idle in transaction", inTransaction: true, client: "10.64.0.9" }],
              rolledBack: 1, subscriptionsDisabled: [], slotsDropped: [], settings: {}, forkId: "fork-1", tookMs: 12, deferred: [], done: true, errors: [...faults.forkErrors],
            }
          : null;
        const status: Status = {
          agent: { version: "sim", startedAt: new Date(now).toISOString(), machine: machineId, db: labels["bp-db"] ?? null, pid: 1, uptimeMs: 1 },
          pg: state.pgUp ? { up: true, version: "PostgreSQL 18.7", lsn: state.lsn, inRecovery: false, checksums: true, ssl: true } : { up: false, error: "starting" },
          activity: { clientSessions: state.sessions, activeQueries: 0, idleInTransaction: 0, lastSeenAt: new Date(now - state.idleForMs).toISOString(), idleForMs: state.idleForMs, transactions: 0 },
          cache: { hit: 99, read: 1, ratio: 0.99 },
          lastCapture,
          captures,
          fork,
          wakes: [],
          hooks: [],
        };
        return status;
      }
      case METHODS.tls:
        return { ssl: true, wrote: ["/var/lib/postgresql/tls/server.crt", "/var/lib/postgresql/tls/server.key"] };
      case METHODS.query: {
        const { sql, params } = decode<QueryRequest>(request);
        state.queries.push(sql);
        if (sql.startsWith("INSERT INTO bp_fault_marks")) {
          const [round, what] = params as [number, string];
          marks.set(machineId, [...(marks.get(machineId) ?? []), { round, what, points: new Set((ctl.state["points"] as Map<string, W>).keys()) }]);
          return { command: "INSERT", rowCount: 1, fields: [], rows: [], ms: 1 };
        }
        if (sql.startsWith("SELECT what FROM bp_fault_marks")) {
          const [round] = params as [number];
          const rows = marksOf(machineId).filter((each) => each.round === round).map((each) => ({ what: each.what })).sort((a, b) => a.what.localeCompare(b.what));
          return { command: "SELECT", rowCount: rows.length, fields: ["what"], rows, ms: 1 };
        }
        return { command: "SELECT", rowCount: 1, fields: ["ok"], rows: [{ ok: true }], ms: 1 };
      }
      case METHODS.probe:
        return { wallMs: 1.2, planningMs: 0.1, executionMs: 1, sharedHit: 16, sharedRead: 0, rows: 1 };
      case METHODS.stalls:
        return { since: new Date(0).toISOString(), maxGapMs: 7, gaps: [] };
      default:
        throw new Error(`the simulated agent has no method ${method}`);
    }
  };

  /** For a demo against the fake: databases named quiet… or staging… have no clients and go idle from their start or
   * last wake; the others have a few clients and a WAL that moves. */
  const since = new Map<string, number>();
  const live = (state: SimAgent, machine: string, db: string, now: number) => {
    if (/^(quiet|staging)/.test(db)) {
      let idleSince = since.get(machine) ?? now;
      for (const event of ctl.state["events"] as W[]) {
        const phase = event["machine_phase"];
        if (phase?.["machine"] === machine && phase["from"] === "PHASE_HIBERNATED" && phase["to"] === "PHASE_RUNNING") idleSince = Math.max(idleSince, Number(event["time"]["seconds"]) * 1000);
      }
      since.set(machine, idleSince);
      Object.assign(state, { sessions: 0, idleForMs: now - idleSince });
    } else {
      const [high, low] = state.lsn.split("/");
      state.lsn = `${high}/${(parseInt(low!, 16) + 4096 + Math.floor(Math.random() * 65536)).toString(16).toUpperCase()}`;
      Object.assign(state, { sessions: 1 + Math.floor(Math.random() * 8), idleForMs: 0 });
    }
  };

  ctl = await control({
    handlers: {
      "Inside.Call": (call: any) =>
        new Promise<void>((resolve, reject) => {
          call.sendMetadata(new grpc.Metadata());
          let start: W | undefined;
          const said: Uint8Array[] = [];
          call.on("data", (request: W) => {
            if (request["start"]) start = request["start"];
            else if (request["chunk"]) said.push(request["chunk"]["bytes"]);
          });
          call.on("end", () => {
            try {
              const bytes = Buffer.concat(said.map((chunk) => Buffer.from(chunk)));
              call.write({ bytes: encoder.encode(JSON.stringify(answer(start!["machine"], start!["method"], new Uint8Array(bytes)))) });
              resolve();
            } catch (error) {
              reject(error);
            }
          });
        }),
    },
    exec: (exec) => {
      execs.push(exec);
      return { output: `ran ${exec.command.join(" ")}\n`, code: 0 };
    },
    ...bind,
  });
  // The SDK takes a bare address as one control node's, asks the cluster for its control nodes and dials the one it
  // is told of: a fake on another address must say its own, or callers are handed to whatever answers on 127.0.0.1.
  if (bind.address) for (const node of ctl.state["controls"] as W[]) node["at"] = bind.address;
  return { control: ctl, agents, agent, execs, faults };
}

export async function sim(): Promise<Sim> {
  const { control: ctl, agents, agent, execs, faults } = await simControl();
  const made: Sim = {
    control: ctl,
    faults,
    client: await connect({ endpoint: "127.0.0.1" }),
    agents,
    execs,
    agent,
    async fresh() {
      await made.client.close();
      made.client = await connect({ endpoint: "127.0.0.1" });
      return made.client;
    },
    async close() {
      await made.client.close();
      await ctl.close();
    },
  };
  return made;
}
