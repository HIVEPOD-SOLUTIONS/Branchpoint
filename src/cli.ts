#!/usr/bin/env node
// bp: Postgres you can fork while it runs.

import { execFileSync, spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Command, Option } from "commander";
import { failed, type Client } from "virtax";
import { AGENT_SERVICE } from "../shared/protocol.ts";
import { DEFAULT_PARTS, PARTS, bench, type Part } from "./bench.ts";
import { loadConfig, paths, saveConfig, type Config } from "./config.ts";
import { Daemon } from "./daemon.ts";
import * as ops from "./ops.ts";
import { proxy } from "./proxy.ts";
import { ms } from "./stats.ts";
import { ensureTls } from "./tls.ts";
import { FAULTS, faultTorture, faultsNamed } from "./faults.ts";
import { torture, type LoadPlace } from "./torture.ts";
import { formatDuration, formatMoment, formatSize, parseDuration, parseMoment } from "./units.ts";
import { APP, L, databases, database, history, hostsOf, open, type Database } from "./vx.ts";

const say = (line = ""): void => void process.stdout.write(`${line}\n`);
const note = (line: string): void => void process.stderr.write(`${line}\n`);
// `bp list | head -1`: a reader that has had enough is not an error.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(0);
  throw error;
});

function table(head: string[], rows: string[][]): void {
  const widths = head.map((cell, column) => Math.max(cell.length, ...rows.map((row) => (row[column] ?? "").length)));
  const line = (cells: string[]) => cells.map((cell, column) => cell.padEnd(widths[column]!)).join("  ").trimEnd();
  say(line(head));
  for (const row of rows) say(line(row));
}

function timings(record: Record<string, number>): string {
  return Object.entries(record).map(([step, took]) => `${step} ${ms(took)}`).join(", ");
}

async function withCtx<T>(work: (ctx: ops.Ctx, config: Config) => Promise<T>): Promise<T> {
  const config = loadConfig();
  const client = await open(config);
  try {
    return await work(ops.context(client, config, note), config);
  } finally {
    await client.close();
  }
}

function connection(db: Database, config: Config, secret: string | undefined): string | null {
  if (!config.domain) return null;
  const params = new URLSearchParams({ sslmode: "verify-full", sslnegotiation: "direct", sslrootcert: join(paths.tls(), "ca.crt") });
  return `postgresql://postgres:${encodeURIComponent(secret ?? "PASSWORD")}@${db.name}.${config.domain}:443/postgres?${params}`;
}

const program = new Command("bp")
  .description("Postgres you can fork while it runs: live branches with a warm cache, point-in-time restore and scale to zero, on virtax.")
  .version("0.1.0");

program
  .command("init")
  .description("set Branchpoint up on a virtax cluster: a network, the base image, TLS for a domain")
  .option("--api <endpoint>", "the control API (VIRTAX_API when not given)")
  .option("--api-key <key>", "an API key (VIRTAX_API_KEY when not given)")
  .option("--domain <domain>", "reach databases at <name>.<domain>:443 through pass-mode hosts that wake them")
  .option("--image <image>", "the Postgres image", "docker.io/library/postgres:18")
  .action(async (options: { api?: string; apiKey?: string; domain?: string; image: string }) => {
    const config = loadConfig();
    const before = config.domain;
    if (options.api) config.api = options.api;
    if (options.apiKey) config.apiKey = options.apiKey;
    if (options.domain) config.domain = options.domain.replace(/^\*\./, "").replace(/\.$/, "");
    config.image = options.image;
    const client = await open(config);
    try {
      const version = await client.cluster.version();
      say(`cluster: build ${version.build}, rules ${version.rules}`);
      const made = (await client.network.list({ labels: { [L.app]: APP } }))[0];
      const network = made ?? (await client.network.create({ name: "branchpoint", labels: { [L.app]: APP } }));
      config.network = network.id;
      say(`network: ${network.id}${made ? "" : " (made)"}`);
      try {
        const service = await client.guestService.get(config.agentService);
        say(`guest service: ${service.name} from ${service.image}, hooks ${service.hooks.join(", ")}`);
      } catch (error) {
        if (!failed(error, "missing")) throw error;
        say(`guest service: ${config.agentService} is not in the cluster's configuration yet; add deploy/cluster.guest-service.toml to cluster.toml and run virtax-install up`);
      }
      if (config.domain) {
        const tls = ensureTls(config.domain);
        say(`tls: *.${config.domain}, authority at ${tls.authorityFile}`);
        const hosts = (await client.range.list()).find((range) => range.use === "hosts");
        say(hosts ? `hosts range: ${hosts.name} ${hosts.blocks.join(", ")}: point *.${config.domain} there in DNS` : "warning: the cluster has no range for hosts");
      }
      note(`making the base disk from ${config.image} (once)`);
      const { baseDisk } = await import("./vx.ts");
      const base = await baseDisk(client, config.image);
      say(`base disk: ${base.id} (${formatSize(base.size)})`);
      saveConfig(config);
      say(`saved ${paths.config()}`);
      // A new domain (the server's address changed, say): the databases there are moved to it.
      if (before && config.domain && before !== config.domain) {
        say(`moving the databases from ${before} to ${config.domain}`);
        for (const line of await ops.moveDomain(ops.context(client, config, note))) say(`  ${line}`);
      }
    } finally {
      await client.close();
    }
  });

program
  .command("doctor")
  .description("check that everything Branchpoint needs is in place")
  .action(async () => {
    const config = loadConfig();
    const check = (ok: boolean, what: string) => say(`${ok ? "ok  " : "FAIL"}  ${what}`);
    check(Boolean(config.api ?? process.env["VIRTAX_API"]), "an API is set (bp init --api or VIRTAX_API)");
    check(Boolean(config.network), "a network is set up (bp init)");
    try {
      const client = await open(config);
      const version = await client.cluster.version();
      check(true, `the API answers: build ${version.build}`);
      const service = await client.guestService.get(config.agentService).catch(() => null);
      check(service !== null, `the ${config.agentService} guest service is configured${service ? `: ${service.image}` : ""}`);
      check(Boolean(service?.hooks.includes("after-start-from-point")), "it is told of starts from a point");
      check(Boolean(service?.hooks.includes("before-capture")), "it is told of captures");
      // A new disk, point or memory waits while its worker's free part of the pool is no more than the reserve. On one
      // node the worker is handed the whole pool, which is not a fault: what counts is what no layer holds.
      const pool = await client.cluster.pool();
      const workers = await client.node.list({ kind: "worker" });
      for (const worker of workers) {
        check(worker.health !== "dead", `worker ${worker.name}: ${formatSize(worker.memoryInUse)} of ${formatSize(worker.memoryTotal)} in use`);
        if (worker.pool !== undefined) check((worker.poolFree ?? 0) > pool.reserve, `worker ${worker.name}: ${formatSize(worker.poolFree)} free of the ${formatSize(worker.pool)} of the pool it was handed, ${formatSize(worker.diskUnpushed)} not in the pool yet; new disks, points and memory wait at ${formatSize(pool.reserve)} or less`);
      }
      for (const volume of pool.volumes) {
        check(volume.size - volume.used > pool.reserve, `pool ${volume.volume}: ${formatSize(volume.used)} used, ${formatSize(volume.handed)} handed to workers, of ${formatSize(volume.size)}; ${formatSize(pool.reserve)} kept for what is new`);
      }
      if (config.domain) check((await client.range.list()).some((range) => range.use === "hosts"), "a range for hosts exists");
      await client.close();
    } catch (error) {
      check(false, `the API answers: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

program
  .command("gc")
  .description("put right branches and restores a killed bp left half done, and remove what nothing needs: load machines, points, disks")
  .option("--dry-run", "say what would go, and remove nothing")
  .action(async (options: { dryRun?: boolean }) =>
    withCtx(async (ctx) => {
      const used = async () => (await ctx.client.cluster.pool()).volumes.reduce((sum, volume) => sum + volume.used, 0);
      const before = await used();
      const { recovered, ...gone } = await ops.collectGarbage(ctx, options);
      if (recovered.length > 0) {
        say(options.dryRun ? "would put right:" : "put right:");
        for (const line of recovered) say(`  ${line}`);
      }
      const verb = options.dryRun ? "would remove" : "removed";
      for (const [what, list] of Object.entries(gone)) {
        say(`${verb} ${list.length} ${what}`);
        for (const item of list) say(`  ${item}`);
      }
      if (!options.dryRun) say(`pool used: ${formatSize(before)} before, ${formatSize(await used())} now (layers may be let go a little later)`);
    }),
  );

program
  .command("create <name>")
  .description("make a new Postgres 18 database")
  .option("--cpus <n>", "processors", (value) => Number(value))
  .option("--memory <size>", "memory, such as 1GiB")
  .option("--disk <size>", "disk, such as 10GiB")
  .option("--idle <duration>", "hibernate after this long without a client (off to never)")
  .option("--every <duration>", "take a rolling point this often while it changes (off to never)")
  .option("--keep <tiers>", "keep rolling points by these tiers, such as 60m,24h,7d")
  .option("--no-host", "make no host for it")
  .action(async (name: string, options: ops.CreateOptions) =>
    withCtx(async (ctx, config) => {
      const made = await ops.create(ctx, name, options);
      say(`${name}: ${made.db.machine.id} running in ${ms(made.total)} (${timings(made.timings)})`);
      if (made.host) {
        say(`host: ${made.host.hostname} (pass, wakes)${made.host.dns.by === "owner" && !made.host.resolves ? `: point it at ${made.host.dns.addresses.join(", ")}` : ""}`);
        say(`connect: psql "${connection(made.db, config, ops.password(made.db))}"`);
      } else {
        say(`connect: bp proxy ${name}`);
      }
    }),
  );

program
  .command("branch <parent> [name]")
  .description("start a branch of a database: now, or from a moment of its history")
  .option("--name <name>", "the branch's name")
  .option("--at <moment>", "from the newest point at or before this moment (12:02, 5m ago, an ISO time)")
  .option("--point <id>", "from this point")
  .option("--no-host", "make no host for it")
  .option("--idle <duration>", "hibernate after this long without a client")
  .action(async (parent: string, positional: string | undefined, options: { name?: string; at?: string; point?: string; host: boolean; idle?: string }) =>
    withCtx(async (ctx, config) => {
      const name = positional ?? options.name;
      if (!name) throw new Error("give the branch a name: bp branch main fix-migration");
      const made = await ops.branch(ctx, parent, name, {
        ...(options.point ? { point: options.point } : {}),
        ...(options.at ? { at: parseMoment(options.at) } : {}),
        host: options.host,
        ...(options.idle ? { idle: options.idle } : {}),
      });
      say(`${name}: branched from ${parent} at ${formatMoment(made.point.at)}${made.point.lsn ? ` (lsn ${made.point.lsn})` : ""} in ${ms(made.total)}`);
      say(`  ${timings(made.timings)}`);
      say(`  fork made safe in ${made.fork.tookMs} ms: ${made.fork.ended.length} inherited sessions ended, ${made.fork.rolledBack} open transactions rolled back${made.fork.slotsDropped.length ? `, slots dropped: ${made.fork.slotsDropped.join(", ")}` : ""}${made.fork.subscriptionsDisabled.length ? `, subscriptions disabled: ${made.fork.subscriptionsDisabled.join(", ")}` : ""}`);
      if (made.fork.errors.length) say(`  warnings: ${made.fork.errors.join("; ")}`);
      if (made.host) say(`connect: psql "${connection(made.db, config, ops.password(made.db))}"`);
    }),
  );

program
  .command("list")
  .alias("ls")
  .description("list databases")
  .option("--json", "as JSON")
  .action(async (options: { json?: boolean }) =>
    withCtx(async (ctx) => {
      const all = await databases(ctx.client);
      if (options.json) return say(JSON.stringify(all.map(({ machine, ...db }) => ({ ...db, machine: machine.id, phase: machine.phase, on: machine.on })), null, 2));
      table(
        ["NAME", "PARENT", "PHASE", "MEMORY", "IDLE→SLEEP", "POINTS", "MADE", "MACHINE"],
        all.map((db) => [db.name, db.parent ?? "-", db.machine.phase, formatSize(db.machine.memory), formatDuration(db.idleAfterMs), formatDuration(db.everyMs), formatMoment(db.made), db.machine.id]),
      );
    }),
  );

program
  .command("info <name>")
  .description("what a database is doing, as its agent sees it")
  .option("--json", "as JSON")
  .action(async (name: string, options: { json?: boolean }) =>
    withCtx(async (ctx, config) => {
      const db = await database(ctx.client, name);
      const status = db.machine.phase === "running" ? await ctx.agent.status(db.machine).catch(() => null) : null;
      const hosts = await hostsOf(ctx.client, name);
      if (options.json) return say(JSON.stringify({ db: { ...db, machine: db.machine.id }, phase: db.machine.phase, hosts, status }, null, 2));
      say(`${db.name}${db.parent ? ` (branch of ${db.parent})` : ""}: ${db.machine.phase} on ${db.machine.on}, ${db.machine.cpus} vCPU, ${formatSize(db.machine.memory)}`);
      say(`machine: ${db.machine.id}${db.from ? `, started from ${db.from}` : ""}`);
      for (const host of hosts) say(`host: ${host.hostname} (${host.mode}${host.wakes ? ", wakes" : ""}) → ${host.to?.machine ?? "nowhere"}`);
      say(`policy: sleep after ${formatDuration(db.idleAfterMs)} idle, point every ${formatDuration(db.everyMs)}, keep ${db.keep}`);
      if (!status) return;
      say(`postgres: ${status.pg.up ? `${status.pg.version?.split(" on ")[0]}, lsn ${status.pg.lsn}, checksums ${status.pg.checksums ? "on" : "off"}, ssl ${status.pg.ssl ? "on" : "off"}` : `down: ${status.pg.error}`}`);
      say(`activity: ${status.activity.clientSessions} sessions (${status.activity.activeQueries} active), idle for ${formatDuration(status.activity.idleForMs)}, cache hit ratio ${status.cache.ratio === null ? "-" : `${(status.cache.ratio * 100).toFixed(1)}%`}`);
      if (status.fork) say(`fork: ${status.fork.at}, from ${status.fork.from ?? "?"} at ${status.fork.mark?.lsn ?? "?"}: ${status.fork.ended.length} sessions ended, ${status.fork.rolledBack} rolled back, ${status.fork.tookMs} ms`);
      if (status.wakes.length) say(`wakes: ${status.wakes.length}, last ${status.wakes.at(-1)!.at}`);
      if (config.domain) say(`connect: psql "${connection(db, config, ops.password(db))}"`);
    }),
  );

program
  .command("rm <name>")
  .description("remove a database, its host and its points")
  .option("--keep-points", "keep its points")
  .option("-y, --yes", "do not ask")
  .action(async (name: string, options: { keepPoints?: boolean; yes?: boolean }) =>
    withCtx(async (ctx) => {
      if (!options.yes && process.stdin.isTTY) {
        process.stdout.write(`remove ${name} and ${options.keepPoints ? "keep" : "all"} its points? [y/N] `);
        const answer = await new Promise<string>((resolve) => process.stdin.once("data", (data) => resolve(String(data).trim())));
        process.stdin.pause();
        if (!/^y(es)?$/i.test(answer)) return say("left as it is");
      }
      const gone = await ops.remove(ctx, name, options);
      say(`${name}: removed, with ${gone.points} points${gone.branches.length ? `; its branches ${gone.branches.join(", ")} run on, on their own` : ""}`);
    }),
  );

program
  .command("points <name>")
  .description("a database's history")
  .option("--json", "as JSON")
  .action(async (name: string, options: { json?: boolean }) =>
    withCtx(async (ctx) => {
      const entries = await history(ctx.client, name);
      if (options.json) return say(JSON.stringify(entries.map(({ point, ...entry }) => ({ ...entry, id: point.id, ready: point.ready })), null, 2));
      table(
        ["AT", "KIND", "LSN", "READY", "PINNED", "POINT"],
        entries.map((entry) => [formatMoment(entry.at), entry.kind, entry.lsn ?? "-", entry.point.failed ? "failed" : entry.point.ready ? "yes" : "no", entry.pinned ? "yes" : "", entry.point.id]),
      );
    }),
  );

program
  .command("point <name>")
  .description("take a point of a database now")
  .option("--pin", "keep it whatever the retention says")
  .action(async (name: string, options: { pin?: boolean }) =>
    withCtx(async (ctx) => {
      const taken = await ops.capture(ctx, await database(ctx.client, name), "manual", { pin: Boolean(options.pin) });
      say(`${taken.history.point.id} at ${formatMoment(taken.history.at)}${taken.history.lsn ? `, lsn ${taken.history.lsn}` : ""} (capture ${ms(taken.captureMs)})`);
    }),
  );

for (const [command, on] of [["pin", true], ["unpin", false]] as const) {
  program
    .command(`${command} <point>`)
    .description(on ? "keep a point whatever the retention says" : "let the retention decide again")
    .action(async (id: string) => withCtx(async (ctx) => say(`${(await ops.pin(ctx, id, on)).point.id}: ${on ? "pinned" : "unpinned"}`)));
}

program
  .command("restore <name>")
  .description("put a database back as it was at a moment, behind the same host")
  .option("--at <moment>", "12:02, 5m ago, or an ISO time")
  .option("--point <id>", "a point of the database")
  .action(async (name: string, options: { at?: string; point?: string }) =>
    withCtx(async (ctx) => {
      if (!options.at && !options.point) throw new Error("say when: --at 12:02 or --point pnt_…");
      const done = await ops.restore(ctx, name, options.point ? { point: options.point } : { at: parseMoment(options.at!) });
      say(`${name}: back at ${formatMoment(done.point.at)}${done.point.lsn ? ` (lsn ${done.point.lsn})` : ""} in ${ms(done.total)} (${timings(done.timings)})`);
      if (done.safety) say(`undo with: bp restore ${name} --point ${done.safety.point.id}`);
    }),
  );

program
  .command("hibernate <name>")
  .alias("sleep")
  .description("hibernate a database now: its memory, buffer cache and all, is kept")
  .action(async (name: string) => withCtx(async (ctx) => {
    const done = await ops.hibernate(ctx, name);
    say(`${name}: ${done.outcome} in ${ms(done.ms)}`);
  }));

program
  .command("wake <name>")
  .description("wake a hibernated database")
  .action(async (name: string) => withCtx(async (ctx) => {
    const done = await ops.wake(ctx, name);
    say(`${name}: ${done.outcome} in ${ms(done.ms)}`);
  }));

program
  .command("connect <name>")
  .description("print a connection string, or open psql with --psql")
  .option("--psql", "run psql (17 or later, for sslnegotiation=direct)")
  .action(async (name: string, options: { psql?: boolean }) =>
    withCtx(async (ctx, config) => {
      const db = await database(ctx.client, name);
      const url = connection(db, config, ops.password(db));
      if (!url) return say(`${name} has no host: run \`bp proxy ${name}\` and connect to 127.0.0.1:15432`);
      if (!options.psql) return say(url);
      spawnSync("psql", [url], { stdio: "inherit" });
    }),
  );

program
  .command("proxy <name>")
  .description("a local port for a database, over the API, that wakes it on connect")
  .option("--port <port>", "local port", (value) => Number(value), 15432)
  .option("--host <address>", "local address", "127.0.0.1")
  .action(async (name: string, options: { port: number; host: string }) => {
    const config = loadConfig();
    const client: Client = await open(config);
    const ctx = ops.context(client, config, note);
    const db = await database(client, name);
    proxy(ctx, name, { host: options.host, port: options.port }, {
      onConnection: (info) => note(`connection to ${info.db}${info.woke ? `: woke it in ${ms(info.wakeMs!)}` : ""}, open in ${ms(info.openMs)}`),
      onError: (error) => note(`connection failed: ${error instanceof Error ? error.message : String(error)}`),
    });
    say(`${name} on ${options.host}:${options.port}: psql "postgresql://postgres:${encodeURIComponent(ops.password(db) ?? "PASSWORD")}@${options.host}:${options.port}/postgres"`);
  });

program
  .command("sql <name> <sql>")
  .description("run SQL in a database through its agent")
  .option("--database <db>", "the Postgres database", "postgres")
  .action(async (name: string, sql: string, options: { database: string }) =>
    withCtx(async (ctx) => {
      const db = await database(ctx.client, name);
      const result = await ctx.agent.query(db.machine, sql, { database: options.database });
      if (result.fields.length) table(result.fields, result.rows.map((row) => result.fields.map((field) => String(row[field] ?? ""))));
      note(`${result.command} ${result.rowCount} (${ms(result.ms)})`);
    }),
  );

program
  .command("daemon")
  .description("the controller: hibernate idle databases, take rolling points, let old ones go")
  .option("--tick <duration>", "how often to look", "5s")
  .option("--min-awake <duration>", "keep a database up at least this long after it wakes", "60s")
  .option("--metrics <address>", "serve the status page (/), its data (/state) and Prometheus metrics (/metrics), such as 127.0.0.1:9187")
  .option("--dry-run", "say what it would do, and do nothing")
  .action(async (options: { tick: string; minAwake: string; metrics?: string; dryRun?: boolean }) => {
    const config = loadConfig();
    const client = await open(config);
    const daemon = new Daemon(ops.context(client, config, (line) => note(`${new Date().toISOString()} ${line}`)), {
      tickMs: parseDuration(options.tick) ?? 5_000,
      retentionEveryMs: 60_000,
      minAwakeMs: parseDuration(options.minAwake) ?? 0,
      ...(options.metrics ? { metrics: options.metrics } : {}),
      ...(options.dryRun ? { dryRun: true } : {}),
    });
    const stop = () => {
      daemon.stop();
      void client.close().finally(() => process.exit(0));
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    note("bp daemon: running");
    await daemon.run();
  });

program
  .command("torture <name>")
  .description("fork a database again and again under pgbench write load, and check every fork")
  .option("--forks <n>", "how many forks", (value) => Number(value), 50)
  .option("--scale <n>", "pgbench scale", (value) => Number(value), 10)
  .option("--clients <n>", "pgbench clients", (value) => Number(value), 8)
  .option("--init", "run pgbench -i even when its tables exist")
  .option("--no-amcheck", "skip pg_amcheck")
  .option("--keep", "keep the branches")
  .addOption(new Option("--load <where>", "where pgbench runs: a machine of its own, over the network, or the database's own machine").choices(["outside", "inside"]).default("outside"))
  .option("--rate <tps>", "limit pgbench to this many transactions a second, all clients together", (value) => Number(value))
  .option("--faults <n>", "instead of forks: this many rounds of a branch or a restore with a fault in it (see --fault)", (value) => Number(value))
  .option("--fault <names...>", `the faults to cycle through, by name or kind: ${[...new Set(FAULTS.map((fault) => fault.split(":")[0]))].join(", ")}`, ["all"])
  .option("--amcheck-every <n>", "with --faults: pg_amcheck the database every n rounds", (value) => Number(value), 10)
  .option("--out <dir>", "where reports go", resolve("bench/results"))
  .action(async (name: string, options: { forks: number; scale: number; clients: number; init?: boolean; amcheck: boolean; keep?: boolean; load: LoadPlace; rate?: number; faults?: number; fault: string[]; amcheckEvery: number; out: string }) =>
    withCtx(async (ctx) => {
      if (options.faults !== undefined) {
        const faults = options.fault.includes("all") ? [...FAULTS] : faultsNamed(options.fault);
        const report = await faultTorture(ctx, name, {
          rounds: options.faults, faults, amcheckEvery: options.amcheck ? options.amcheckEvery : 0, scale: options.scale, clients: options.clients,
          init: Boolean(options.init), load: options.load, ...(options.rate ? { rate: options.rate } : {}), out: options.out,
        }, undefined, (round) =>
          say(`round ${String(round.index).padStart(3)}: ${round.ok ? "sound" : "NOT SOUND"}  ${round.fault.padEnd(26)} ${(round.outcome ?? "?").padEnd(7)} ${round.ran}${round.amcheck === null ? "" : `, amcheck ${round.amcheck ? "ok" : "FAILED"}`}${round.ok ? "" : `: ${round.problems.join("; ")}`}`),
        );
        say(`\n${report.rounds.length} faults: ${report.sound} all or nothing and sound, ${report.unsound} not; the database after: invariant ${report.parent.invariant ? "held" : "BROKEN"}, amcheck ${report.parent.amcheck === null ? "not run" : report.parent.amcheck ? "clean" : "FAILED"}`);
        if (report.unsound > 0 || !report.parent.invariant || report.parent.amcheck === false) process.exitCode = 1;
        return;
      }
      const report = await torture(ctx, name, { ...options, init: Boolean(options.init), keep: Boolean(options.keep) }, (check) =>
        say(
          check.checked
            ? `fork ${String(check.index).padStart(3)}: ${check.ok ? "clean" : "NOT CLEAN"}  ${ms(check.totalMs)} to safe, held still ${check.heldStillMs === null ? "?" : ms(check.heldStillMs)}, ${check.sessionsEnded} sessions ended, ${check.rolledBack} rolled back, invariant ${check.invariant.ok ? "ok" : "BROKEN"}, amcheck ${check.amcheck ? (check.amcheck.ok ? "ok" : "FAILED") : "-"}${check.error ? `: ${check.error}` : ""}`
            : `fork ${String(check.index).padStart(3)}: NOT CHECKED: ${check.error ?? "?"}`,
        ),
      );
      say(`\n${report.forks.length} forks under load: ${report.clean} clean, ${report.corrupt} not${report.unchecked ? `, ${report.unchecked} not checked` : ""}; parent invariant ${report.parent.invariant.ok ? "held" : "BROKEN"}`);
      // 1: something is not sound; 2: all that was checked is, but not every fork could be checked.
      if (report.corrupt > 0 || !report.parent.invariant.ok) process.exitCode = 1;
      else if (report.unchecked > 0) process.exitCode = 2;
    }),
  );

program
  .command("bench <name>")
  .description("measure branching, cold copies, memory, density, restore and wake; write a Markdown table")
  .option("--runs <n>", "runs of each", (value) => Number(value), 10)
  .option("--scale <n>", "pgbench scale of the data", (value) => Number(value), 10)
  .option("--memory-branches <n>", "branches started at once for the memory measure", (value) => Number(value), 5)
  .option("--density-branches <n>", "branches the density part starts from one point", (value) => Number(value), 20)
  .option("--density-at-once <n>", "how many of them are started at a time", (value) => Number(value), 8)
  .addOption(new Option("--only <parts...>", `measure only these (density only when named: ${DEFAULT_PARTS.join(", ")} otherwise)`).choices([...PARTS]))
  .option("--out <dir>", "where reports go", resolve("bench/results"))
  .action(async (name: string, options: { runs: number; scale: number; memoryBranches: number; densityBranches: number; densityAtOnce: number; only?: Part[]; out: string }) =>
    withCtx(async (ctx) => {
      const done = await bench(ctx, name, {
        runs: options.runs, scale: options.scale, memoryBranches: options.memoryBranches, densityBranches: options.densityBranches, densityAtOnce: options.densityAtOnce,
        parts: options.only ?? DEFAULT_PARTS, out: options.out,
      });
      say(done.markdown);
      note(`written to ${done.file}`);
    }),
  );

program
  .command("agent-image")
  .description("build the bp-agent image (docker build) to push for the guest service")
  .argument("<tag>", "such as ghcr.io/you/bp-agent:0.1.0")
  .action((tag: string) => {
    execFileSync("docker", ["build", "-f", "agent/Dockerfile", "-t", tag, "."], { stdio: "inherit", cwd: resolve(dirname(fileURLToPath(import.meta.url)), "..") });
    say(`built ${tag}; push it and name it in cluster.toml under [[cluster.guest_services]] as "${AGENT_SERVICE}"`);
  });

program.parseAsync().catch((error: unknown) => {
  const message = failed(error) ? `${error.failure.class}/${(error.failure as { code: string }).code}: ${error.message}` : error instanceof Error ? error.message : String(error);
  note(`bp: ${message}`);
  process.exit(1);
});
