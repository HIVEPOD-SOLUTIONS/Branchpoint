# Branchpoint

**Postgres you can fork while it runs.** A [virtax](https://github.com/boxd-sh/virtax) App: managed Postgres 18 with
live branches that start with a warm buffer cache, point-in-time restore without WAL replay, and scale to zero with
wake on connect. Your team runs it on one server.

**Demo video (under 3 minutes): [youtu.be/aqAZzGQkxFM](https://youtu.be/aqAZzGQkxFM)**: a branch of a running
database under load, a dropped table brought back by point-in-time restore, and a sleeping database woken by a
connection, on EC2.

Real output, from an EC2 instance running virtax:

```console
$ bp branch spike spike-b --no-host
spike-b: branched from spike at 20:48:47 (lsn 0/1773F88) in 3.46 s
  capture 5.20 ms, mark 207.6 ms, disk 11.8 ms, start 3.21 s, fork-safe 14.0 ms, host 5.10 ms
  fork made safe in 325 ms: 1 inherited sessions ended, 0 open transactions rolled back
```

The parent keeps serving traffic. It is held still only while virtax captures it: a few hundred milliseconds here,
under nested virtualization, and the capture call itself answers in about 4 ms. The branch is a full copy of the running
Postgres, taken at a single instant: every page of its buffer cache, every committed row, nothing to recover. Its
queries read nothing from disk.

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
| First touch of a page | a read from storage | a page fault into memory shared with the parent |
| Branch a sleeping database | wake it first | yes: capturing does not wake a hibernated machine |
| Restore to a moment | replay WAL up to it | start from the point; replay nothing |

A fork carries everything along, though, including what must not run twice. Most of the work here is in
[making the fork safe](#under-the-hood-making-a-forked-postgres-safe) and in [proving it is sound](#proof-forks-under-write-load).

## Results

Measured on 30 December 2026 on an AWS EC2 **m7i.xlarge** (4 vCPU, 16 GiB, eu-west-1) with **nested
virtualization**, which makes every page fault and VM exit dearer than on the bare metal virtax is tested on.
virtax 0.1.28, Ubuntu 26.04 (kernel 7.0-aws). Postgres 18.7 in a 1 vCPU / 1 GiB machine, `shared_buffers=256MB`,
pgbench scale 10 (`pgbench_accounts`: 16,394 pages, 128 MiB) prewarmed in the parent, and a `CHECKPOINT` before the
runs. `bp bench main` and `bp torture` write these tables to `bench/results/`.

| Measure | Median | p95 | n |
|---|---|---|---|
| **Branch: capture → Postgres safe to use** | **1.15 s** | 1.27 s | 10 |
| Capture call (the parent keeps serving) | 4.05 ms | 183 ms | 10 |
| Cold copy of the same point: capture → first answer (boot + recovery) | 1.92 s | 3.28 s | 8 |
| Branch: first full scan of `pgbench_accounts` | 741 ms, **0 buffers read** | 759 ms | 10 |
| Cold copy: first full scan | 667 ms, 16,393 buffers read | 1.38 s | 8 |
| Branch: the same scan again | **125 ms** | 130 ms | 10 |
| Cold copy: the same scan again | 180 ms | 185 ms | 8 |
| Branch: first index lookup | 3.14 ms | 7.55 ms | 10 |
| Cold copy: first index lookup | 0.60 ms | 14.8 ms | 8 |
| Worker memory added per branch: idle / after 10 s of pgbench | **0 B** / 59.8 MiB | | 5 branches |
| Point-in-time restore, host switched | 1.26 s | 1.56 s | 10 |
| The restore's cut-over (host pointed at the restored machine) | **5.75 ms** | 10.7 ms | 10 |
| Hibernate / wake (API) | 789 ms / 434 ms | 1.15 s / 439 ms | 10 |
| **Wake on connect**: hibernated → `SELECT 1` through the `--wakes` host, direct TLS | **562 ms** | 650 ms | 10 |
| The same through `bp proxy` / connecting when awake | 510 ms / 33 ms | 3.09 s / 38 ms | 10 |
| **Forks under pgbench load verified clean** (invariant and `pg_amcheck`), pgbench in the database's machine | **100 / 100** | | 100 |
| Under that load (8 clients, scale 10): parent held still during a capture | 262 ms | 380 ms | 100 |
| Under that load: capture call / capture → branch safe to use | 8.70 ms / 2.85 s | 11.3 ms / 6.32 s | 100 |
| Under that load: the agent making the fork safe (ending sessions and waiting for them to go) | 669 ms | 925 ms | 100 |
| **Forks verified clean, pgbench in a machine of its own over the network** | **93 / 93 checked** | | 95 |
| Under that load: inherited sessions the agent ended, per fork | **9 of 9** | | 93 |
| Under that load: in-flight transactions rolled back in the forks | 524 in all, at least one in every fork | | 93 |
| Under that load: parent held still during a capture | 278 ms | | 94 |

The **cold copy** is the honest baseline: a machine booted from a copy of the *same point's disk*, without its memory.
That is what storage-level branching gives. Both measure the same data at the same instant.

What the numbers say:

* **A branch is ready sooner and reads nothing from disk.** It answers in about a second, with the parent's buffer
  cache in place: 0 of 16,394 pages read. A cold copy of the same point needs about 1.9 s to boot and recover (4 s for
  the first, when nothing was cached on the worker) and then reads every page from storage.
* **The first touch is not free.** The branch's memory is the point's, shared copy-on-write, and the first time the
  branch touches a page it takes a page fault into that memory. Under nested virtualization a fault is dear: the first
  full scan, 128 MiB of buffers, cost about as much as the cold copy's reads, 741 against 667 ms. Those reads came from
  the worker's cache, though: the first cold copy, with nothing cached, took 1.75 s. A database whose working set is
  touched once and then reused gains; one that touches all of it once, as here, is about even under nested
  virtualization. Bare metal, where faults are much cheaper, was not measured.
* **After the first touch the branch keeps the parent's cache.** The same scan again: 125 ms on the branch, 180 ms on
  the cold copy. A sequential scan of a table larger than a quarter of `shared_buffers` keeps only a small ring of
  buffers, so the cold copy reads again where the branch has every page.
* **Under load a branch takes longer.** With eight pgbench clients writing, a branch was safe to use in 2.85 s
  (median): the parent is held still for about 260 ms during the capture, and the agent waits for each ended session
  to exit, its transaction rolled back, before it hands the branch over. All 100 such forks passed both checks.
* **The fork-safety agent does its job with real clients.** With pgbench in a machine of its own, its clients'
  sessions are ones a fork inherits but whose clients never reach it. In every one of the 93 forks checked, the agent
  ended all 9 inherited sessions, and Postgres rolled back 524 transactions caught mid-flight, at least one per fork.
  Every fork still passed the invariant and `pg_amcheck`. That run stopped at fork 95, not on a failed check: fork
  94's agent did not answer in time, so it could not be checked, and fork 95's point never became ready because
  the storage pool had no room left above its reserve ([finding 6](#findings-about-virtax)).
* **Memory is shared.** Five branches of a 1 GiB machine added nothing measurable to the worker while idle, and 60 MiB
  each after 10 s of pgbench writes.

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

`bp torture main --forks 100` runs pgbench (8 clients, TPC-B-like) against the database and forks it again and again
while it writes. By default pgbench runs in **a machine of its own** on Branchpoint's network and connects to the
database's address with its password, as real clients do. A fork inherits their sessions, but their packets keep
going to the parent, so the agent has to end them. `--load inside` runs pgbench in the database's own machine
instead: a fork then carries a copy of pgbench too, which init may stop before the agent's hook runs, so Postgres
rolls those sessions back itself. Every fork is checked three ways:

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

## Proof: all or nothing under faults

A branch and a restore take several steps against virtax: a point, a disk, a machine, the wait for it to run and be
made safe, a host. A `bp` can be killed between any two, a machine can be stopped as it starts, a server can lose
power. Each operation is therefore a transaction with **one commit**:

* **Branch.** What it makes (the point, the disk, the machine) carries its **owner**, `<computer>.<pid>.<start>`.
  Its last step takes the owner off the machine: that is the commit. A step that fails takes away what came before it.
* **Restore.** The new machine starts beside the database without its name. The commit is one change that gives it
  the database's name with a **generation** one above the old machine's: from then on it is the database, whatever
  happens. Then the host is pointed at it, and the old machine is retired.
* **`bp gc`** puts right what a killed `bp` left. A branch not committed is taken away; so is a restore not committed,
  and the database stays as it was. A restore that was committed is finished: hosts pointed at it, the old machine
  retired. It never touches what a `bp` that still runs owns, so it is safe beside anything.
* A fork the agent could not make safe without an error is **not handed over**: the branch or restore fails and is
  undone. A wait for a machine that someone stopped gives up at once, not after 180 s.

`bp torture <db> --faults 100` proves it under pgbench load. Each round does one operation with one fault in it:

| Fault | What happens |
|---|---|
| `crash-branch:<step>`, `crash-restore:<step>` | `bp branch` / `bp restore` runs as a process of its own and is killed with **SIGKILL** right after one step (`BP_CRASH_AT`): every step, in turn |
| `crash-branch:random`, `crash-restore:random` | the same, killed at a random moment |
| `stop-branch`, `stop-restore` | the new machine is stopped by force as soon as it exists, while `bp` carries on |
| `power-cut` | the database's machine is stopped by force under load and started again, after a commit was acknowledged |

Then it runs `bp gc`, as an operator would, and checks:

* **All or nothing.** The outcome is "nothing" (no branch; the database as it was) or "all" (a whole, sound branch;
  the database restored). For a kill at a known step it is the one the commit says: nothing before it, all after.
* **Nothing left behind.** No machine, disk or point of a `bp` that has gone, no restore machine, one machine with
  the database's name, and every host of it at that machine.
* **The database is sound.** pgbench's invariant holds, it takes a write, and pg_amcheck passes every few rounds.
* **A restore is wholly one state.** Marks written just before and just after the target point tell which state the
  database is in, and they must agree with the machine it runs on.
* **Durability.** A commit acknowledged just before a power cut is there after it.

On virtax's fake control plane every fault passes, both in process (`test/faults.test.ts`) and with real `bp`
processes killed with SIGKILL (`scripts/smoke.sh`). The report goes to `bench/results/faults-*.md`.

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
6. **A database forked often holds pool space until it is removed, and at the pool's reserve new disks wait without
   end.** After two torture runs, about 200 forks of one database under pgbench with each point removed after its
   check, the single node's 64 GiB pool held 48 GiB. Removing the leftover points gave back little (48.0 → 47.4
   GiB); removing the database itself took it to 8.5 GiB. So the database held the 40 GiB, most likely as the layers
   each capture froze of its boot disk, which stay with the disk after their points go. Once the worker's free part
   of the pool came down to the 16 GiB reserve, new disks waited: a fork's point never became ready, with the worker
   log repeating `no segment granted`, and a new database's machine never began its command. virtax says why, in
   the machine's `waiting` ("its disk waits for room in the pool"), but its waits have no limit, so a caller that
   sets none hangs. Branchpoint gives up after 180 s and prints what virtax says; `bp doctor` checks each worker's
   free space against the reserve, and `bp gc` removes what Branchpoint left behind.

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

Without a domain, use `<ip-with-dashes>.sslip.io`: every name under it resolves to that address. When the server's
address changes (an EC2 instance stopped and started, without an Elastic IP), run `bp init --domain` with the new
one: every database moves there. Its host is made again under the new name, and its Postgres is given the new
certificate; a sleeping one is woken for that and put back to sleep.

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
scripts/proofs.sh 100 50                    # in tmux: 100 faults under load, then 50 branches from one point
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
| `bp torture <name> [--forks 100]` · `bp torture <name> --faults 100 [--fault crash-branch …]` | the proof |
| `bp bench <name> [--only density --density-branches 100]` | the numbers; density starts many branches from one point on one worker |
| `bp init [--domain <new>]` | set up; with a new domain, every database moves there |
| `bp gc [--dry-run]` | put right what a killed `bp` left half done, and remove what nothing needs |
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
| Faults, density, domain | branch and restore stopped after every step, what `bp gc` makes of each, failures undone without gc, gc beside a running `bp`. Then on Node (Node 22 on the PATH or in `BP_NODE`), long scenarios in one run: the whole fault run with every fault once under load, density with branches started from one point a few at a time, and a move to a new domain with a sleeping database and one without a host | `bun run test` |
| CLI | the Node bundle, end to end, against the fake cluster (on Node) in another process, with `bp torture --faults` killing real `bp` processes at every step, density, and `bp init` moving every database to a new domain | `scripts/smoke.sh` |
| Real cluster | the four risks, then the torture test and benchmarks; the fault run, density and a long torture run one after another | `scripts/day1.sh`, `bp torture`, `bp bench`, `scripts/proofs.sh` |

## Limits, honestly

* **One worker.** A single-node virtax cluster cannot move machines, so this does not use live migration.
* A branch shares its parent's **system identifier**, as any physical copy does. Its WAL diverges from the parent's
  on the same timeline, so it must not be fed to the parent's standbys. Branchpoint disables archiving in branches
  for this reason.
* Jobs inside the database (`pg_cron` and similar) run in the branch too. Turn them off there if they reach outside.
* Branches are for development, testing, analysis and recovery. The parent's durability is whatever its virtax disk
  gives (on one host, one copy).
* `bp create` is not all or nothing yet: a `bp` killed while creating leaves a database without its host, which
  `bp rm` takes away.
* Writes to a database while it is being restored go to the old machine and are not in the restored one: a restore
  puts the database back as it was, and they come after that.
* An owner on another computer cannot be asked whether it still runs: `bp gc` waits 6 hours before it takes what that
  owner left.

## Built during the hackathon

Everything in this repository was written during the virtax holiday hackathon, from 30 December 2026 to
2 January 2027: the agent, the controller and CLI, the fork-safety work, the torture test, the benchmarks, the
tests and the deployment files. It builds on the `virtax` TypeScript SDK (Apache-2.0), the official `postgres:18`
image, `pg`, `commander` and `@grpc/grpc-js`.

## License

Apache-2.0
