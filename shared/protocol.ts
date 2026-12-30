// The wire between the controller (`bp`) and the agent inside every database machine (`bp-agent`).
//
// The agent is a virtax guest service. The controller reaches it with `client.machine.service(m, "bp-agent").unary(...)`,
// which carries raw bytes to a method path on the agent's socket. Both sides encode JSON: the messages are small, and
// JSON keeps the agent free of generated code.

export const AGENT_SERVICE = "bp-agent";
export const AGENT_VERSION = "0.1.0";

export const METHODS = {
  status: "/branchpoint.v1.Agent/Status",
  probe: "/branchpoint.v1.Agent/Probe",
  query: "/branchpoint.v1.Agent/Query",
  stalls: "/branchpoint.v1.Agent/Stalls",
  tls: "/branchpoint.v1.Agent/Tls",
} as const;

export type Method = (typeof METHODS)[keyof typeof METHODS];

/** What a machine's `services` entry gives the agent as its config. */
export interface AgentConfig {
  /** The database's name in Branchpoint (`main`, `fix-migration`). */
  db: string;
  /** How the agent reaches Postgres from inside the machine. Loopback is trusted by the official image. */
  pg?: { host?: string; port?: number; user?: string; database?: string };
  /** How often the agent samples pg_stat_activity, in milliseconds. */
  sampleMs?: number;
  /** What the after-start-from-point hook does beyond ending inherited sessions. */
  fork?: { dropSlots?: boolean; disableSubscriptions?: boolean; neutraliseArchiving?: boolean; dropSyncStandbys?: boolean };
}

/** What the before-capture hook records, in the agent's memory, the instant before virtax captures the machine. The
 * memory is captured too, so a machine started from that point finds the mark of the moment it was made from. */
export interface CaptureMark {
  at: string;
  /** pg_current_wal_insert_lsn(): every WAL record at or before it is in the point. */
  lsn: string;
  timeline: number | null;
  clientSessions: number;
  openTransactions: number;
}

export interface EndedSession {
  pid: number;
  user: string | null;
  application: string | null;
  backendType: string;
  state: string | null;
  /** The session had a transaction open: ending it rolled that transaction back. */
  inTransaction: boolean;
  client: string | null;
}

/** What the after-start-from-point hook did to make a forked Postgres safe to use. */
export interface ForkReport {
  at: string;
  machine: string;
  /** The machine the point was captured from, when the agent ran there. */
  from: string | null;
  /** The parent's capture mark, read back from the forked memory. */
  mark: CaptureMark | null;
  /** The lsn the branch starts its own history at. */
  lsn: string | null;
  ended: EndedSession[];
  rolledBack: number;
  subscriptionsDisabled: string[];
  slotsDropped: string[];
  settings: Record<string, string>;
  forkId: string;
  tookMs: number;
  /** Steps that ran after the hook answered, because the hook's 5 s budget was close. */
  deferred: string[];
  done: boolean;
  errors: string[];
}

export interface HookRecord {
  moment: "before-capture" | "after-start-from-point" | "after-wake";
  at: string;
  tookMs: number;
  ok: boolean;
  error?: string;
}

export interface Status {
  agent: { version: string; startedAt: string; machine: string | null; db: string | null; pid: number; uptimeMs: number };
  pg: {
    up: boolean;
    error?: string;
    version?: string;
    startedAt?: string;
    lsn?: string;
    inRecovery?: boolean;
    systemIdentifier?: string;
    checksums?: boolean;
    ssl?: boolean;
  };
  activity: {
    /** Client sessions other than the agent's own. */
    clientSessions: number;
    activeQueries: number;
    idleInTransaction: number;
    /** The last time the agent saw a client session, or the agent's start, or the last wake: whichever is latest. */
    lastSeenAt: string;
    idleForMs: number;
    /** Transactions committed and rolled back over every database, the agent's own left out. */
    transactions: number;
  };
  cache: { hit: number; read: number; ratio: number | null };
  lastCapture: CaptureMark | null;
  captures: number;
  fork: ForkReport | null;
  wakes: { at: string; sleptMs: number | null }[];
  hooks: HookRecord[];
}

export interface ProbeRequest {
  sql: string;
  database?: string;
}

/** One query timed inside the machine, with what EXPLAIN (ANALYZE, BUFFERS) says of the buffer cache. */
export interface ProbeResult {
  wallMs: number;
  planningMs: number;
  executionMs: number;
  sharedHit: number;
  sharedRead: number;
  rows: number;
}

export interface QueryRequest {
  sql: string;
  database?: string;
  params?: unknown[];
}

export interface QueryResult {
  command: string;
  rowCount: number;
  fields: string[];
  rows: Record<string, unknown>[];
  ms: number;
}

/** Gaps in the agent's 5 ms ticker: the machine was held still, as for a capture. */
export interface StallsResult {
  since: string;
  maxGapMs: number;
  gaps: { at: string; ms: number }[];
}

export interface TlsRequest {
  certificate: string;
  key: string;
}

export interface TlsResult {
  ssl: boolean;
  wrote: string[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encode(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(value ?? null));
}

export function decode<T>(bytes: Uint8Array): T {
  const text = decoder.decode(bytes);
  return (text === "" ? null : JSON.parse(text)) as T;
}
