// The controller's side of the agent: typed calls over virtax's guest channel.

import type { Client, MachineId, OciMachine } from "virtax";
import {
  METHODS,
  decode,
  encode,
  type Method,
  type ProbeResult,
  type QueryResult,
  type StallsResult,
  type Status,
  type TlsResult,
} from "../shared/protocol.ts";

type Inside = OciMachine | MachineId;

export class AgentClient {
  constructor(
    private readonly client: Client,
    private readonly service: string,
  ) {}

  private async call<T>(machine: Inside, method: Method, request: unknown, timeoutMs: number): Promise<T> {
    const channel = this.client.machine.service(machine, this.service);
    return decode<T>(await channel.unary(method, encode(request), { signal: AbortSignal.timeout(timeoutMs) }));
  }

  status(machine: Inside, timeoutMs = 5_000): Promise<Status> {
    return this.call(machine, METHODS.status, null, timeoutMs);
  }

  probe(machine: Inside, sql: string, database?: string): Promise<ProbeResult> {
    return this.call(machine, METHODS.probe, { sql, ...(database ? { database } : {}) }, 120_000);
  }

  query(machine: Inside, sql: string, options: { database?: string; params?: unknown[]; timeoutMs?: number } = {}): Promise<QueryResult> {
    const { timeoutMs = 120_000, ...rest } = options;
    return this.call(machine, METHODS.query, { sql, ...rest }, timeoutMs);
  }

  stalls(machine: Inside, since?: Date): Promise<StallsResult> {
    return this.call(machine, METHODS.stalls, since ? { since: since.toISOString() } : {}, 5_000);
  }

  tls(machine: Inside, certificate: string, key: string): Promise<TlsResult> {
    return this.call(machine, METHODS.tls, { certificate, key }, 30_000);
  }
}
