# The 3-minute video

One take, under 3 minutes, of four things working on a real cluster: a branch under load, point-in-time restore,
scale to zero with wake on connect, then the proof. A terminal split in two (`bp` on the left, `pgbench` and `psql`
on the right) and the status page in a browser tab beside it.

## Setup, off camera

Ubuntu's `postgresql-client-18` has no pgbench (the server package has it), so pgbench runs from the `postgres:18`
image, on the host's network, with Branchpoint's CA where the connection string looks for it. `--init` passes
Ctrl-C on to pgbench, which as the first process of its container would not stop on it:

```bash
cat >> ~/.bashrc <<'EOF'
pgbench() { docker run --rm -it --init --network host -v "$HOME/.branchpoint/tls:$HOME/.branchpoint/tls:ro" docker.io/library/postgres:18 pgbench "$@"; }
EOF
source ~/.bashrc
```

A database that sleeps after 30 s without clients and takes a point every minute, with pgbench data, prewarmed:

```bash
bin/bp gc && bin/bp doctor | tail -3            # all ok: the worker has room above the pool's reserve
bin/bp create app --idle 30s --every 1m
pgbench -i -s 10 "$(bin/bp connect app)"
bin/bp sql app "CREATE EXTENSION IF NOT EXISTS pg_prewarm"
bin/bp sql app "SELECT pg_prewarm('pgbench_accounts')"
```

* `tmux new -s demo`, `Ctrl-b %` for the two panes, `Ctrl-b c` for a window for the daemon. Zoom the terminal so the
  text reads in a video.
* The daemon takes the rolling points, hibernates and serves the status page:
  `bin/bp daemon --metrics 0.0.0.0:9187`, with port 9187 open to your own address only (or
  `--metrics 127.0.0.1:9187` and `ssh -L 9187:127.0.0.1:9187 server`). Open `http://<server>:9187/`.
* One dry run of the whole take, then reset: `bin/bp rm fix-migration -y`, start pgbench again, and give it two
  minutes so rolling points exist.

## The take

| Time | Do | Say |
|---|---|---|
| 0:00–0:15 | The README | "Branchpoint: Postgres you can fork while it runs. A virtax App, on one server." |
| 0:15–0:45 | Right, already running: `pgbench -c 8 -T 900 -P 5 "$(bin/bp connect app)"`. Left: `bin/bp branch app fix-migration \| grep -v connect:` | "This forks the running machine, memory and all. The parent keeps serving: look at pgbench." Point at the time to safe and "inherited sessions ended, open transactions rolled back". |
| 0:45–1:10 | `bin/bp sql fix-migration "EXPLAIN (ANALYZE, BUFFERS) SELECT sum(abalance) FROM pgbench_accounts"` | "Every buffer a hit, none read: the branch has the parent's cache. A copy of the disk alone reads all 16,000 pages." The cold-copy row of the results table. |
| 1:10–1:30 | `bin/bp sql fix-migration "ALTER TABLE pgbench_accounts DROP COLUMN filler"`, then `bin/bp sql <db> "SELECT count(*) FROM information_schema.columns WHERE table_name = 'pgbench_accounts'"` on `fix-migration` and on `app` | "A destructive migration on the branch. The parent still has its four columns." |
| 1:30–2:00 | Right: stop pgbench, `psql "$(bin/bp connect app)"`, `DROP TABLE pgbench_history;`. Left: `bin/bp points app`, then `bin/bp restore app --at "2m ago"`. Right: `SELECT count(*) FROM pgbench_history;`, twice: psql loses the old machine, connects again, and the second answers from the restored one | "A rolling point every minute while it changes. Restore starts the point beside the database and moves the host to it in a few milliseconds, with no WAL replay. Same address, and the table is back." |
| 2:00–2:25 | `\q` in psql. The status page: app's idle bar fills and the row turns "hibernated". Then `psql "$(bin/bp connect app)" -c "select 1"`, and the row turns "running", "woke after …" | "Idle is seen from inside Postgres. The host held my connection while the machine woke." Cut or speed up the wait. |
| 2:25–2:50 | The fork-safety table in the README, then the torture rows of the results | "A fork inherits sessions, slots, archiving and a synchronous standby that hangs every commit. The agent makes each safe in the after-start-from-point hook. Proof: 100 of 100 forks clean under load, invariant and `pg_amcheck` with checksums; with clients over the network, 93 of 93, the agent ending all 9 inherited sessions in each and Postgres rolling back 524 transactions caught mid-flight." |
| 2:50–3:00 | The results table | "Measured with `bp bench`. Code, tests and the findings about virtax are in the repo." |

## Mind

* **Restore within 2 minutes of the `DROP`, and pgbench must have run 3 minutes before it.** The drop writes WAL, so
  the daemon takes a rolling point within a minute, without the table. `--at "2m ago"` picks the newest point at
  least 2 minutes old, which is from before the drop while the drop is younger than that. In the dry run a slow
  `--at "1m ago"` picked a point taken just after the drop.
* **A client stays connected until the restore is done.** Without one, app sleeps 30 s after pgbench stops, and
  `bp sql` asks its agent, which does not wake it; a connection through the host does.
* **No password on screen.** `bp create`, `bp branch` and a bare `bp connect` print a connection string with it,
  hence `grep -v connect:`; inside `$(…)` it is not shown. The database answers on port 443 to anyone with it.
* Nothing else secret on screen either: no `env`, `deploy/cluster.toml`, `deploy/.virtax-state/` or API key, and no
  notifications.
* **Room in the pool.** A database forked many times holds pool space until it is removed
  ([finding 6](../README.md#findings-about-virtax)); with too little above the reserve, nothing new starts.
* Afterwards, close port 9187 again.
