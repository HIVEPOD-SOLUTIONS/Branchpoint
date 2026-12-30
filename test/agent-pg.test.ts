// The agent as virtax runs it: Node and the bundled agent, started inside a postgres:18 machine's root with its environment
// cleared, reached on its socket with init's own Configure and Hook calls. Docker stands in for the machine.
//
// A fork cannot be made outside virtax, so the test builds what a fork inherits by hand, in the one Postgres: client
// sessions from outside with an open transaction holding a row lock, a running query, an idle session, a logical
// subscription with its slot, WAL archiving and a synchronous standby that never connects. Then it tells the agent of a
// start from a point, as init does in a forked machine, and checks that every one of them is dealt with.
//
// Run with `bun run test:pg`: it needs docker, and Node 22 or later as `node` or in BP_NODE, whose binary is put in the
// container as the image would put it.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pg from "pg";
import { METHODS, decode, encode, type ProbeResult, type QueryResult, type Status, type StallsResult, type TlsResult } from "../shared/protocol.ts";
import { GuestSocket } from "./helpers/guest.ts";

const enabled = process.env["BP_TEST_PG"] === "1";
const name = `bp-agent-test-${process.pid}`;
const root = resolve(import.meta.dir, "..");
const bundle = join(root, "dist", "bp-agent.js");

/** The Node binary the image would carry: BP_NODE, or the `node` on the PATH, of 22 or later. */
function nodeBinary(): string {
  const node = process.env["BP_NODE"] ?? execFileSync("sh", ["-c", "command -v node"], { encoding: "utf8" }).trim();
  const major = Number(execFileSync(node, ["-p", "process.versions.node.split('.')[0]"], { encoding: "utf8" }).trim());
  if (major < 22) throw new Error(`${node} is Node ${major}: the agent needs 22 or later; set BP_NODE to one`);
  return node;
}

let dir = "";
let port = 0;
let guest: GuestSocket;

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function connect(database = "postgres", extra: Partial<pg.ClientConfig> = {}): Promise<pg.Client> {
  const client = new pg.Client({ host: "127.0.0.1", port, user: "postgres", password: "test", database, ...extra });
  client.on("error", () => {});
  await client.connect();
  return client;
}

async function status(): Promise<Status> {
  return decode<Status>(await guest.call(METHODS.status, new Uint8Array()));
}

describe.skipIf(!enabled)("bp-agent inside postgres:18", () => {
  beforeAll(async () => {
    execFileSync("bun", ["run", "build:agent"], { cwd: root, stdio: "ignore" });
    const node = nodeBinary();
    dir = mkdtempSync(join(tmpdir(), "bp-agent-"));
    execFileSync("chmod", ["777", dir]);
    docker(
      "run", "-d", "--name", name, "-e", "POSTGRES_PASSWORD=test", "-p", "127.0.0.1::5432",
      "-v", `${bundle}:/svc/bp-agent.js:ro`, "-v", `${node}:/svc/node:ro`, "-v", `${dir}:/run/bp-test`,
      "postgres:18", "postgres", "-c", "wal_level=logical", "-c", "archive_mode=on", "-c", "archive_command=true",
    );
    for (let tries = 0; ; tries += 1) {
      try {
        // The entrypoint starts a server, sets up, stops it and starts the real one: wait for the one on TCP.
        docker("exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres");
        port = Number(docker("port", name, "5432/tcp").split(":").at(-1));
        const probe = await connect();
        await probe.end();
        break;
      } catch (error) {
        if (tries > 60) throw error;
        await sleep(500);
      }
    }
    // As init runs it: from the image's directory, environment cleared but for PATH, the socket's path last.
    docker("exec", "-d", name, "sh", "-c", "cd /svc && exec env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin ./node bp-agent.js /run/bp-test/agent.sock 2>>/run/bp-test/agent.log");
    for (let tries = 0; !existsSync(join(dir, "agent.sock")); tries += 1) {
      if (tries > 100) throw new Error(`the agent did not start: ${readFileSync(join(dir, "agent.log"), "utf8")}`);
      await sleep(100);
    }
    docker("exec", name, "chmod", "777", "/run/bp-test/agent.sock");
    guest = new GuestSocket(join(dir, "agent.sock"));
    await guest.configure({ db: "main", sampleMs: 200 }, "mch_parent", "started");
  }, 120_000);

  afterAll(() => {
    guest?.close();
    try {
      docker("rm", "-f", name);
    } catch {}
    if (dir && !process.env["BP_TEST_KEEP"]) rmSync(dir, { recursive: true, force: true });
    else if (dir) console.log(`kept ${dir}`);
  });

  test("reports Postgres 18 with checksums on", async () => {
    const seen = await status();
    expect(seen.agent.db).toBe("main");
    expect(seen.agent.machine).toBe("mch_parent");
    expect(seen.pg.up).toBe(true);
    expect(seen.pg.version).toContain("PostgreSQL 18");
    expect(seen.pg.checksums).toBe(true);
  });

  test("counts client sessions and leaves its own out", async () => {
    await sleep(400);
    expect((await status()).activity.clientSessions).toBe(0);
    const client = await connect();
    await sleep(500);
    const busy = await status();
    expect(busy.activity.clientSessions).toBe(1);
    expect(busy.activity.idleForMs).toBeLessThan(1_000);
    await client.end();
    await sleep(1_200);
    const quiet = await status();
    expect(quiet.activity.clientSessions).toBe(0);
    expect(quiet.activity.idleForMs).toBeGreaterThan(500);
  });

  test("probes a query with its buffer counts", async () => {
    const setup = await connect();
    await setup.query(`CREATE TABLE accounts (id int PRIMARY KEY, balance int NOT NULL); INSERT INTO accounts SELECT g, 100 FROM generate_series(1, 20000) g`);
    await setup.end();
    const probe = decode<ProbeResult>(await guest.call(METHODS.probe, encode({ sql: "SELECT sum(balance) FROM accounts" })));
    expect(probe.rows).toBe(1);
    expect(probe.sharedHit + probe.sharedRead).toBeGreaterThan(0);
    await expect(guest.call(METHODS.probe, encode({ sql: "DELETE FROM accounts" }))).rejects.toThrow(/only reads/);
  });

  test("runs a query in another database", async () => {
    const result = decode<QueryResult>(await guest.call(METHODS.query, encode({ sql: "SELECT current_database() AS db", database: "template1" })));
    expect(result.rows[0]).toEqual({ db: "template1" });
  });

  test("before-capture marks the lsn within a few milliseconds", async () => {
    const took = await guest.hook("before-capture");
    const seen = await status();
    expect(seen.lastCapture?.lsn).toMatch(/^[0-9A-F]+\/[0-9A-F]+$/);
    expect(seen.captures).toBe(1);
    expect(took).toBeLessThan(500);
  });

  test("after-start-from-point makes the fork safe", async () => {
    // A publisher and a subscriber in the one server, with the slot made first (a subscription to its own server would
    // otherwise wait for itself).
    const admin = await connect();
    await admin.query(`CREATE DATABASE pubdb`);
    await admin.query(`CREATE DATABASE subdb`);
    const pub = await connect("pubdb");
    await pub.query(`CREATE TABLE items (id int PRIMARY KEY); CREATE PUBLICATION pub FOR TABLE items`);
    await pub.query(`SELECT pg_create_logical_replication_slot('sub_slot', 'pgoutput')`);
    await pub.end();
    const sub = await connect("subdb");
    await sub.query(`CREATE TABLE items (id int PRIMARY KEY)`);
    await sub.query(`CREATE SUBSCRIPTION sub CONNECTION 'host=127.0.0.1 dbname=pubdb user=postgres' PUBLICATION pub WITH (create_slot = false, slot_name = 'sub_slot')`);
    await sub.end();
    for (let tries = 0; tries < 50; tries += 1) {
      const { rows } = await admin.query(`SELECT active FROM pg_replication_slots WHERE slot_name = 'sub_slot'`);
      if (rows[0]?.active) break;
      await sleep(200);
    }

    // What the parent's clients leave behind in a fork.
    const holder = await connect(); // an open transaction holding a row lock
    await holder.query(`BEGIN`);
    await holder.query(`UPDATE accounts SET balance = balance + 1 WHERE id = 1`);
    const idle = await connect();
    const sleeper = await connect();
    const sleeping = sleeper.query(`SELECT pg_sleep(60)`).catch((error: Error) => error);
    const holderPid = (await holder.query(`SELECT pg_backend_pid() AS pid`)).rows[0].pid as number;
    await admin.query(`ALTER SYSTEM SET synchronous_standby_names = 'standby_that_never_comes'`);
    await admin.query(`SELECT pg_reload_conf()`);
    await admin.end();
    await sleep(300);

    // As init does in the fork: configure again with the new machine's id, then tell of the start from the point.
    await guest.hook("before-capture");
    await guest.configure({ db: "fix-migration", sampleMs: 200 }, "mch_branch", "config-changed");
    const took = await guest.hook("after-start-from-point");
    expect(took).toBeLessThan(5_000);

    let fork = (await status()).fork;
    for (let tries = 0; !fork?.done && tries < 50; tries += 1) {
      await sleep(100);
      fork = (await status()).fork;
    }
    expect(fork?.errors).toEqual([]);
    expect(fork?.done).toBe(true);
    expect(fork?.from).toBe("mch_parent");
    expect(fork?.machine).toBe("mch_branch");
    expect(fork?.mark?.lsn).toMatch(/\//);
    expect(fork?.ended.map((ended) => ended.pid)).toContain(holderPid);
    expect(fork?.ended.length).toBeGreaterThanOrEqual(3);
    expect(fork?.rolledBack).toBeGreaterThanOrEqual(2);
    expect(fork?.subscriptionsDisabled).toEqual(["subdb.sub"]);
    expect(fork?.slotsDropped).toEqual(["sub_slot"]);
    expect(fork?.settings["archive_command"]).toBe("true");
    expect(fork?.settings["synchronous_standby_names"]).toBe("");

    // The inherited sessions are gone, their transaction rolled back and its lock released.
    expect(await sleeping).toBeInstanceOf(Error);
    await expect(holder.query(`SELECT 1`)).rejects.toThrow();
    await expect(idle.query(`SELECT 1`)).rejects.toThrow();

    const fresh = await connect("postgres", { statement_timeout: 3_000 });
    await fresh.query(`SET lock_timeout = '1s'`);
    // Takes the row the parent's session held, and commits without waiting for a standby.
    await fresh.query(`UPDATE accounts SET balance = 0 WHERE id = 1`);
    const { rows } = await fresh.query(`SELECT balance FROM accounts WHERE id = 2`);
    expect(rows[0].balance).toBe(100);
    const settings = (await fresh.query(`SELECT current_setting('bp.db') AS db, current_setting('bp.fork_id') AS fork, current_setting('archive_command') AS archive, current_setting('synchronous_standby_names') AS sync`)).rows[0];
    expect(settings).toEqual({ db: "fix-migration", fork: fork!.forkId, archive: "true", sync: "" });
    await fresh.end();

    const subscriber = await connect("subdb");
    const subscription = (await subscriber.query(`SELECT subenabled, subslotname FROM pg_subscription WHERE subname = 'sub'`)).rows[0];
    expect(subscription).toEqual({ subenabled: false, subslotname: null });
    await subscriber.end();
    await Promise.all([holder.end(), idle.end(), sleeper.end()].map((ending) => ending.catch(() => {})));
  }, 60_000);

  test("follows a new name: a branch is configured as itself after it starts", async () => {
    await guest.configure({ db: "renamed", sampleMs: 200 }, "mch_branch", "config-changed");
    let seen = "";
    for (let tries = 0; tries < 30 && seen !== "renamed"; tries += 1) {
      await sleep(100);
      const client = await connect();
      seen = (await client.query(`SELECT current_setting('bp.db') AS db`)).rows[0].db;
      await client.end();
    }
    expect(seen).toBe("renamed");
    expect((await status()).agent.db).toBe("renamed");
  });

  test("after-wake counts as activity", async () => {
    await sleep(600);
    expect((await status()).activity.idleForMs).toBeGreaterThan(400);
    await guest.hook("after-wake");
    const seen = await status();
    expect(seen.wakes.length).toBe(1);
    expect(seen.activity.idleForMs).toBeLessThan(400);
  });

  test("turns TLS on, and Postgres takes direct TLS connections", async () => {
    const work = mkdtempSync(join(tmpdir(), "bp-tls-"));
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "1", "-subj", "/CN=*.db.test", "-addext", "subjectAltName=DNS:*.db.test", "-keyout", join(work, "key"), "-out", join(work, "crt")], { stdio: "ignore" });
    const answer = decode<TlsResult>(await guest.call(METHODS.tls, encode({ certificate: readFileSync(join(work, "crt"), "utf8"), key: readFileSync(join(work, "key"), "utf8") })));
    rmSync(work, { recursive: true, force: true });
    expect(answer.ssl).toBe(true);
    expect(docker("exec", name, "stat", "-c", "%U %a", "/var/lib/postgresql/tls/server.key")).toBe("postgres 600");
    // libpq 18 inside the machine, as a client with sslnegotiation=direct would arrive through a pass-mode host.
    const direct = docker("exec", "-e", "PGPASSWORD=test", name, "psql", "host=127.0.0.1 user=postgres sslmode=require sslnegotiation=direct", "-Atc", "SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()");
    expect(direct).toBe("t");
  }, 30_000);

  test("sees the machine held still", async () => {
    docker("pause", name);
    await sleep(300);
    docker("unpause", name);
    await sleep(100);
    const stalls = decode<StallsResult>(await guest.call(METHODS.stalls, encode({})));
    expect(stalls.maxGapMs).toBeGreaterThan(200);
  });
});
