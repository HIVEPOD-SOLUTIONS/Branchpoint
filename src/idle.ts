// When a database may be hibernated. virtax hibernates on request and leaves "idle" to whoever asks: this is
// Branchpoint's answer, from what the agent sees inside Postgres.

import type { Status } from "../shared/protocol.ts";

export interface IdleInput {
  status: Status | null;
  /** How long without a client session before hibernating; null turns it off for this database. */
  idleAfterMs: number | null;
  now: number;
  /** When the controller last saw the machine wake or start: it stays up at least `minAwakeMs` after. */
  awakeSince: number | null;
  minAwakeMs: number;
}

export type IdleDecision = { hibernate: true; idleForMs: number } | { hibernate: false; why: string };

export function decideIdle(input: IdleInput): IdleDecision {
  if (input.idleAfterMs === null) return { hibernate: false, why: "scale to zero is off" };
  const status = input.status;
  if (status === null) return { hibernate: false, why: "the agent did not answer" };
  if (!status.pg.up) return { hibernate: false, why: "postgres is not up" };
  if (status.pg.inRecovery) return { hibernate: false, why: "postgres is recovering" };
  if (status.fork && !status.fork.done) return { hibernate: false, why: "the fork is still being made safe" };
  const sessions = status.activity.clientSessions;
  if (sessions > 0) return { hibernate: false, why: `${sessions} client session${sessions === 1 ? "" : "s"}` };
  if (status.activity.idleForMs < input.idleAfterMs) return { hibernate: false, why: `idle for ${Math.round(status.activity.idleForMs / 1000)}s` };
  if (input.awakeSince !== null && input.now - input.awakeSince < input.minAwakeMs) return { hibernate: false, why: "woke only just now" };
  return { hibernate: true, idleForMs: status.activity.idleForMs };
}
