// Branchpoint's own settings. Everything about the databases themselves lives in virtax, as labels on machines, points
// and hosts: this file only says how to reach the cluster and what new databases are made of.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AGENT_SERVICE } from "../shared/protocol.ts";

export interface Defaults {
  cpus: number;
  memory: string;
  disk: string;
  /** Hibernate after this long without a client session; "off" to never. */
  idle: string;
  /** Take a rolling point this often while the database changes; "off" to never. */
  every: string;
  /** Retention tiers for rolling points. */
  keep: string;
  sharedBuffers: string;
}

export interface Config {
  /** The control API, as vx takes it; VIRTAX_API when not set. */
  api?: string;
  /** VIRTAX_API_KEY when not set. */
  apiKey?: string;
  image: string;
  /** The network every database's machine joins, made by `bp init`. */
  network?: string;
  /** Databases are reached at <name>.<domain> through a pass-mode host, when set. */
  domain?: string;
  agentService: string;
  defaults: Defaults;
}

export const defaults: Config = {
  image: "docker.io/library/postgres:18",
  agentService: AGENT_SERVICE,
  defaults: { cpus: 1, memory: "1GiB", disk: "10GiB", idle: "5m", every: "60s", keep: "60m,24h,7d", sharedBuffers: "256MB" },
};

export function home(): string {
  return process.env["BP_HOME"] ?? join(homedir(), ".branchpoint");
}

export const paths = {
  config: () => join(home(), "config.json"),
  credentials: () => join(home(), "credentials.json"),
  tls: () => join(home(), "tls"),
};

export function loadConfig(): Config {
  const file = paths.config();
  const saved = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Partial<Config>) : {};
  return { ...defaults, ...saved, defaults: { ...defaults.defaults, ...saved.defaults } };
}

export function saveConfig(config: Config): void {
  writePrivate(paths.config(), `${JSON.stringify(config, null, 2)}\n`);
}

/** Postgres passwords of the databases made here, by root database: virtax never gives a secret's value back. */
export function loadCredentials(): Record<string, string> {
  const file = paths.credentials();
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, string>) : {};
}

export function saveCredential(root: string, password: string | undefined): void {
  const all = loadCredentials();
  if (password === undefined) delete all[root];
  else all[root] = password;
  writePrivate(paths.credentials(), `${JSON.stringify(all, null, 2)}\n`);
}

export function writePrivate(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, content, { mode: 0o600 });
  chmodSync(file, 0o600);
}
