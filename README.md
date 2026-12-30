# Branchpoint

**Postgres you can fork while it runs.** A [virtax](https://github.com/boxd-sh/virtax) App: managed Postgres 18 with
live branches that start with a warm buffer cache, point-in-time restore without WAL replay, and scale to zero with
wake on connect. Your team runs it on one server.

```console
$ bp branch main fix-migration
fix-migration: branched from main at 12:02:31 (lsn 0/3A51C2F8) in …
  capture …, disk …, start …, fork-safe …, host …
  fork made safe in … ms: 8 inherited sessions ended, 6 open transactions rolled back
connect: psql "postgresql://postgres:…@fix-migration.db.example.com:443/postgres?sslmode=verify-full&sslnegotiation=direct&…"
```

The parent keeps serving traffic. The branch is a full copy of the running Postgres, taken at a single instant:
every page in its buffer cache, every committed row. Its first query runs as fast as it would on the parent.

## Why this is new

Storage-level branching (Neon, Aurora clones, ZFS/LVM snapshots) copies **disk**. Every branch then starts **cold**:
it replays WAL from the last checkpoint, and its buffer cache is empty, so the first minutes of queries read from
storage.

virtax can capture a whole machine (memory, processors, devices and disks) at one instant and copy nothing: memory is
copy-on-write, through virtax's own kernel module. A machine started from such a *point* carries on exactly where the
original was. Branchpoint makes that safe and useful for Postgres:

|  | Disk-only branch | Branchpoint branch |
|---|---|---|
| What is copied | data files | the running machine: memory, CPU state, disks |
| Startup | crash recovery (WAL replay) | none: Postgres is already running |
| Buffer cache | empty | the parent's, shared copy-on-write |
| Branch a sleeping database | wake it first | yes: capturing does not wake a hibernated machine |
| Restore to a moment | replay WAL up to it | start from the point; replay nothing |

A fork carries everything along, though, including what must not run twice. Most of the work here is in
[making the fork safe](#under-the-hood-making-a-forked-postgres-safe) and in [proving it is sound](#proof-forks-under-write-load).

## Results

> Measured with `bp bench main` and `bp torture main` on **[fill in: server, CPU, RAM]**, virtax **[build]**,
> Postgres 18.7, a 1 vCPU / 1 GiB machine with `shared_buffers=256MB`, pgbench scale 10 (~150 MB).
> The tables are written to `bench/results/` by the commands. Medians and p95 over 10 runs.

| Measure | Median | p95 | Command |
|---|---|---|---|
| Branch: capture → Postgres safe to use | … | … | `bp bench main --only branch` |
| Branch: first query (index lookup) | … | … | 〃 |
| Branch: full scan, buffers read from disk | … | … | 〃 (expect 0) |
| Cold copy of the same point: capture → first answer | … | … | `bp bench main --only cold` |
| Cold copy: full scan, buffers read from disk | … | … | 〃 |
| Worker memory added per branch, idle / after writes | … | … | `bp bench main --only memory` |
| Point-in-time restore, host switched | … | … | `bp bench main --only restore` |
| Wake on connect (hibernated → `SELECT 1`) | … | … | `bp bench main --only wake` |
| Parent held still during a capture | … | … | `bp torture main` |
| **Forks under write load verified clean** | **… / …** | | `bp torture main --forks 100` |

The **cold copy** row is the honest baseline: a machine booted from a copy of the *same point's disk*, without its
memory. That is what storage-only branching gives. Both rows measure the same data at the same instant.

## How it works

```mermaid
flowchart LR
  subgraph you[" "]
    cli["bp CLI"]
    daemon["bp daemon<br/>idle → hibernate<br/>rolling points · retention<br/>/metrics"]
  end
  subgraph vx["virtax (one server)"]
    api["control API<br/>gRPC :7400"]
    subgraph w["worker"]
      main["main<br/>postgres:18 + bp-agent"]
      br["fix-migration<br/>(started from a point)"]
      pts[("points<br/>memory + disks,<br/>copy-on-write")]
    end
    ing["ingress :443<br/>pass mode, SNI,<br/>--wakes hosts"]
  end
  client["psql / app<br/>sslnegotiation=direct"] -- "main.db.example.com:443" --> ing --> main
  cli & daemon -- "SDK (TypeScript)" --> api
  api -- "guest channel" --> main & br
  main -. capture .-> pts -. start .-> br
```

* **One machine per database.** The official `postgres:18` image runs as a virtax OCI machine. Its data lives on the
  boot disk (see [findings](#findings-about-virtax)), a copy-on-write copy of one shared base disk made from the
  image, grown to the size asked for.
* **`bp-agent`**, a virtax *guest service*, runs inside every database machine: Node 22 and one bundled file, in
  an image of their own. init starts it beside Postgres, configures it with the database's name, and tells it of three moments:
  `before-capture`, `after-start-from-point` and `after-wake`. It also samples `pg_stat_activity` every second and
  answers the controller over the guest channel (`client.machine.service(m, "bp-agent").unary(...)`).
* **`bp`** is the CLI and the controller: TypeScript on the official SDK (`virtax` on npm), run on Node 22.
* **No state of its own.** Everything Branchpoint knows lives in virtax as labels: a database is a machine labelled
  `bp-db=main`, its history is the points labelled `bp-db=main`, each with its kind, time and WAL position. Any number
  of `bp` processes see the same thing, and a controller that restarts has lost nothing.
* **Reaching a database:** `<name>.<domain>:443` through a virtax host in **pass** mode with **wakes** on. Postgres 17+
  clients can open TLS directly (`sslnegotiation=direct`), so the first bytes on the wire are a TLS ClientHello whose
  SNI names the database. Ingress routes by it without terminating TLS, and holds the connection while a hibernated
  machine wakes. Postgres holds the certificate itself: one wildcard per install, signed by a local CA, so clients can
  use `sslmode=verify-full`. Without DNS, `bp proxy <name>` gives a local port over the API's tunnel and wakes the
  database too.

### Branching, step by step

1. `machine.capture(parent)`. Just before it, the agent's **before-capture** hook records `pg_current_wal_insert_lsn()`
   **in its own memory**, which is then captured. The controller reads it back and labels the point with it, so every
   point says exactly which WAL position it holds.
2. Copy the point's boot disk (copy-on-write, no data moves) and `machine.create({ from: { point, disk } })`, with its
   net given again on the same network.
3. In the new machine, init configures the agent with the new machine's id, then runs **after-start-from-point**,
   which makes the fork safe (below). The controller waits for the agent's report, then configures it with the
   branch's name and creates its host.

## Under the hood: making a forked Postgres safe

A machine started from a point resumes **every process** of the original mid-instruction. For Postgres that means the
postmaster, every backend, every open transaction and every lock. That is what makes the branch hot. It also brings
along hazards. Each one below is handled in [`agent/fork.ts`](agent/fork.ts) and tested against a real Postgres 18 in
[`test/agent-pg.test.ts`](test/agent-pg.test.ts):

| Inherited from the parent | Why it is a problem in the fork | What the agent does |
|---|---|---|
| Client sessions over the network | Their clients talked to the parent's address: nobody answers in the fork, so each backend waits up to TCP keepalive (2 h) **holding its locks and its open transaction**. Its PRNG state is also the parent's. | `pg_terminate_backend` on every client backend and walsender that began before the fork, then waits until they have exited: open transactions roll back and their locks are released. The branch holds exactly the **committed** state at the capture instant. |
| A synchronous standby in `synchronous_standby_names` | It never connects to the fork, so **every commit hangs**, the agent's own included. (Found by the tests: the first version hung here.) | First of all, and outside any transaction: `ALTER SYSTEM SET synchronous_standby_names = ''` + reload. The agent's own sessions run with `synchronous_commit = local`. |
| Logical replication subscriptions | The fork's apply worker would connect to the publisher **with the parent's slot** and fight over it. Dropping the subscription in the branch would drop the parent's slot on the publisher. | `ALTER SUBSCRIPTION … DISABLE` and `SET (slot_name = NONE)` in each database, before ending the apply workers. |
| Replication slots | Nothing consumes them in a fork: they hold WAL back until the disk fills. | Dropped (logical ones from their own database). |
| WAL archiving | The fork writes segments with the parent's timeline and file names; archived, they **overwrite the parent's archive**. | `archive_command = 'true'` (and `archive_library` reset): segments are recycled, nothing is shipped. |
| Its identity | Tools need to tell a branch from its parent. | `bp.db`, `bp.fork_id`, `bp.forked_at`, `bp.forked_from`, `bp.fork_lsn` as settings: `SELECT current_setting('bp.fork_lsn')` in any session. |

The agent's own connection came along too. It is let go and a new one taken, so nothing of the parent's sessions
survives. New sessions are safe: the postmaster forks each backend afresh, and the backend seeds its random state
from the kernel, whose pool the guest kernel reseeds when it learns it was forked.

init gives each hook 5 seconds. The agent answers within 3.5 s whatever happens. A step still running then finishes
after the answer and is reported as `deferred`, and the controller waits for the agent's report (`fork.done`), not
for the hook.

## Proof: forks under write load

`bp torture main --forks 100` runs pgbench (8 clients, TPC-B-like) against the database **inside its machine** and
forks it again and again while it writes. Every fork is checked three ways:

1. **Logical invariant.** pgbench's transaction adds one delta to an account, a teller and a branch, and logs it in
   `pgbench_history`, all in one transaction. In any consistent state,
   `Σ abalance = Σ tbalance = Σ bbalance = Σ delta`. A fork that caught a transaction half-applied, or lost a page,
   breaks it.
2. **Physical integrity.** `pg_amcheck --all --heapallindexed` reads every heap and B-tree page and checks every live
   tuple has its index entries. Postgres 18 enables **data checksums at initdb**, so every page read is also verified
   against its checksum.
3. **Usability.** A write and a commit in the branch. A fork that kept a lock, or waits for a standby, hangs here.

It also records, per fork, how long the parent was **held still**: the agent runs a 5 ms ticker and reports gaps.
It records the inherited sessions ended and transactions rolled back, too. After the load stops, the parent passes
the same checks. The report goes to `bench/results/torture-*.md`.

## Scale to zero

virtax hibernates on request and leaves "idle" to you. Branchpoint's answer:

* The agent samples `pg_stat_activity` inside Postgres every second. A database is idle when it has had **no client
  session** (its own left out, walsenders counted) for its `--idle` time (default 5 min).
* `bp daemon` checks every database each tick and hibernates idle ones. It never hibernates when in doubt: agent
  silent, Postgres down or recovering, a fork not yet safe. It never hibernates within `--min-awake` (default 60 s) of
  a wake, which it learns from the cluster's event stream whoever caused it.
* Hibernation keeps memory, so the buffer cache survives sleep. A connection to `<name>.<domain>:443` wakes the
  machine (the host holds the connection meanwhile). The agent's **after-wake** hook counts the wake as activity.

## Point-in-time restore

* `bp daemon` takes a **rolling point** every `--every` (default 60 s), but only if the WAL position moved since the
  last one: an unchanged database gets none.
* **Retention** tiers per database, such as `--keep 60m,24h,7d`: every point for an hour, one per hour for a day, one
  per day for a week. The newest point, pinned points (`bp pin`), and points a running branch started from are never
  removed. The policy is a pure function, unit-tested.
* `bp restore main --at 12:02` (or `--at "5m ago"`, or `--point pnt_…`) starts the newest point at or before that
  moment **beside** the current machine. Once its Postgres is safe, it points the database's host at it, then retires
  the old machine. Clients see one dropped connection. A point of the database just before the restore is taken and
  pinned, so every restore can be undone.
* `bp branch main audit --at 12:02` does the same into a new database and leaves `main` alone.

## Findings about virtax

Things learned building this, worth knowing for anyone building on virtax:

1. **gRPC over Bun's HTTP/2 breaks on both ends.** As a *client*, Bun 1.2.22 never gives back connection-level
   flow-control credit, so once 64 KiB of answers have come over one connection, every later call hangs. With the
   SDK's own fake control plane, Bun stops at call 64 with 1 KB answers, and a daemon polling agents would stop
   after about an hour. As a *server*, Bun sends frames that Node's HTTP/2 client counts as invalid, and Node drops
   the connection about every 500 calls (3993 of 4000 calls answered). Node 22 passes both (400/400 and 4000/4000).
   So everything that speaks gRPC runs on Node 22, and Bun is only the build tool: the controller is bundled to
   `dist/bp.js` and the agent to `dist/bp-agent.js`. The agent on Node answers 4000 of 4000 calls over one
   connection from a Node client (`bun run soak:agent`). Both are worth knowing for anyone using the SDK, whose
   package advertises Bun support.
2. **init does not format an empty disk.** A block device needs a file system already (`holds no file system init
   knows`), but init *grows* ext4 online to the disk's size. So Postgres keeps its data on the boot disk, made from
   the image and grown. One disk per database also makes a point a single consistent unit.
3. **Guest services are not chrooted.** init runs the service's command from its image directory but in the
   machine's root, so the binary uses the machine's C and C++ libraries (`postgres:18`, Debian, has them). The
   command's first word is found in the image (`/node`), and its other words are taken as given, from the image's
   directory (`bp-agent.js`).
4. **A bare address is one control node's.** Given an IP, the SDK asks the cluster for its control nodes and dials
   the address it is told. A test cluster on another address must advertise its own, or callers end up on whatever
   answers at the advertised one.
5. **A machine from a point needs its devices given again**, the same names (`devices do not line up` otherwise).
   Its agent is configured again with the new machine's id before `after-start-from-point`.

## Run it

**Server:** Linux with KVM (bare metal, or a VM with nested virtualization), Ubuntu 24.04 or 26.04, 8–16 GB RAM,
100 GB+ disk. If its kernel is older than 6.17 or lacks `CONFIG_MAPPING_DIRTY_HELPERS`, `setup-server.sh` installs
Ubuntu's generic kernel and asks for a reboot. Two scripts make a cloud server for it, with ports 80, 443 and
30000–32767 open and the API port closed:

* **Google Cloud:** `bash deploy/gcp.sh` (in Cloud Shell) makes a VM the way virtax's GCP guide does: an Intel N2
  with nested virtualization, Ubuntu 26.04, IP forwarding.
* **AWS:** `bash deploy/aws.sh` (in CloudShell, or with AWS CLI 2.33.21+) makes an `m7i.xlarge` with nested
  virtualization (Intel only on EC2), which fits the 5-vCPU quota a new account starts with. Ubuntu 26.04, 200 GiB
  gp3, source/destination check off. `TYPE=c5n.metal` makes bare metal instead, the kind virtax's AWS guide tests
  (it needs a 72-vCPU quota, and a metal instance takes up to 20 minutes to boot). It checks the quota first and
  prints the increase request if it is too low.

Without a domain, use `<ip-with-dashes>.sslip.io`: every name under it resolves to that address.

```bash
git clone https://github.com/HIVEPOD-SOLUTIONS/Branchpoint && cd Branchpoint
scripts/setup-server.sh                     # generic kernel (reboot, run again); checks KVM; installs node 22, bun, docker, psql 18, vx
bun install && bun run build && bun run build:agent
bin/bp agent-image ghcr.io/<you>/bp-agent:0.1.0 && docker push ghcr.io/<you>/bp-agent:0.1.0
scripts/cluster-toml.sh ghcr.io/<you>/bp-agent:0.1.0 > deploy/cluster.toml   # this server's addresses, the agent
virtax-install up deploy/cluster.toml
export VIRTAX_API_KEY=…                     # the operator key virtax-install saved in deploy/.virtax-state/
bin/bp init --api <the server's own address> --domain 34-77-1-2.sslip.io   # or db.example.com, pointed at the server
scripts/day1.sh                             # the four risky things, PASS/FAIL
```

Without a cluster, `scripts/status-demo.sh` runs virtax's own fake control plane with simulated agents, makes a
family of databases on it, and starts `bp daemon` with the status page at http://127.0.0.1:9187/. Nothing runs
inside the machines: sessions, WAL and idle time are simulated, and `staging` goes idle and sleeps after 45 s.
`scripts/smoke.sh` runs every CLI command against the same fake.

### Commands

| | |
|---|---|
| `bp create <name> [--memory 1GiB] [--disk 10GiB] [--idle 5m] [--every 60s] [--keep 60m,24h,7d]` | a new Postgres 18 |
| `bp branch <parent> <name> [--at <moment> \| --point <id>]` | a live branch, now or from history |
| `bp list` · `bp info <name>` · `bp sql <name> "<sql>"` | what there is, and what it is doing |
| `bp points <name>` · `bp point <name> [--pin]` · `bp pin/unpin <point>` | history |
| `bp restore <name> --at 12:02` | point-in-time restore behind the same host |
| `bp hibernate <name>` · `bp wake <name>` | by hand |
| `bp connect <name> [--psql]` · `bp proxy <name>` | reach it |
| `bp daemon [--metrics 127.0.0.1:9187]` | scale to zero, rolling points, retention; status page, `/state`, `/metrics` |
| `bp torture <name> [--forks 100]` · `bp bench <name>` | the proof and the numbers |
| `bp rm <name>` · `bp doctor` · `bp init` | |

`bp daemon --metrics 127.0.0.1:9187` serves three things, all read-only:

* **`/`, a status page.** It shows the databases as a family tree, each with its phase, client sessions, cache hit
  ratio, and an idle timer filling toward its sleep threshold (or the reason it will not sleep). Below that are a
  timeline of the selected database's points (rolling, branch, manual, pre-restore, pinned) and what the daemon did
  lately (hibernated, woke, branched, restored, let points go). One self-contained file with no external requests,
  so it works through an SSH tunnel (`ssh -L 9187:127.0.0.1:9187 server`). It follows the light or dark system
  setting.
* **`/state`**, the same as JSON.
* **`/metrics`**, per-database Prometheus metrics that virtax's VMMs do not export: client sessions, active
  queries, idle seconds, transactions, cache hit ratio, hibernations, wakes, points taken and expired.

The daemon notices changes made by anyone, so a `bp branch` run elsewhere, a wake through a host, or a point taken
with `vx` all show up. [`deploy/bp-daemon.service`](deploy/bp-daemon.service) runs it under systemd.

## Tests

| Layer | What runs | Command |
|---|---|---|
| Pure logic | retention tiers, idle policy, durations/moments, stats | `bun run test` |
| Controller | create, branch, branch of branch, points, restore with host cut-over, hibernate/wake, remove, daemon (idle → hibernate, rolling points only on WAL change, retention, the family tree and events it reports, its HTTP routes and the status page's script), all through the real SDK against **virtax's own fake control plane** with a simulated agent behind its guest channel | `bun run test` |
| Agent | **Node and the bundled agent** inside a **real `postgres:18`** container, started as init starts it (from its directory, environment cleared), driven over its socket with init's own `Configure` and `Hook` calls. A hand-made fork (sessions holding a row lock, a running query, a subscription with its slot, archiving, a synchronous standby that never comes) is checked hazard by hazard, plus TLS with `sslnegotiation=direct`, stall detection and wake | `bun run test:pg` |
| Agent, long-lived | 4000 status calls over one connection from a Node HTTP/2 client, which drops a connection whose peer sends invalid frames | `bun run soak:agent` |
| CLI | the Node bundle, end to end, against the fake cluster (on Node) in another process | `scripts/smoke.sh` |
| Real cluster | the four risks, then the torture test and benchmarks | `scripts/day1.sh`, `bp torture`, `bp bench` |

## Limits, honestly

* **One worker.** A single-node virtax cluster cannot move machines, so this does not use live migration.
* A branch shares its parent's **system identifier**, as any physical copy does. Its WAL diverges from the parent's
  on the same timeline, so it must not be fed to the parent's standbys. Branchpoint disables archiving in branches
  for this reason.
* Jobs inside the database (`pg_cron` and similar) run in the branch too. Turn them off there if they reach outside.
* Branches are for development, testing, analysis and recovery. The parent's durability is whatever its virtax disk
  gives (on one host, one copy).

## Built during the hackathon

Everything in this repository was written during the virtax holiday hackathon, from 30 December 2026 to
2 January 2027: the agent, the controller and CLI, the fork-safety work, the torture test, the benchmarks, the
tests and the deployment files. It builds on the `virtax` TypeScript SDK (Apache-2.0), the official `postgres:18`
image, `pg`, `commander` and `@grpc/grpc-js`.

## License

Apache-2.0
