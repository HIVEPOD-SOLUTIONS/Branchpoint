# The 3-minute video

A screen recording: one terminal on the left (`bp`), one on the right (`psql` / `pgbench`). Have `main` made with
pgbench data (`bp create main --idle 30s`, `bp sql main` … or `pgbench -i -s 10`) and the daemon running in a third
pane (`bp daemon --metrics 127.0.0.1:9187`), with its status page open in a browser beside the terminals (through
`ssh -L 9187:127.0.0.1:9187 server`). Do one dry run, and record the numbers from `bench/results/` beforehand.

| Time | Show | Say |
|---|---|---|
| 0:00–0:15 | README title, the diagram | "Branchpoint: Postgres you can fork while it runs, as a virtax App, on one server." |
| 0:15–0:40 | Right: pgbench writing to `main`. Left: `bp branch main fix-migration` | "This forks the whole running machine, memory and all. The parent keeps serving: look at pgbench." Point at the timings line and "8 inherited sessions ended, 6 transactions rolled back". |
| 0:40–1:05 | `bp sql fix-migration "EXPLAIN (ANALYZE, BUFFERS) SELECT sum(abalance) FROM pgbench_accounts"`, then the same on a cold copy (from the bench table) | "Shared read = 0: the buffer cache is the parent's. A disk-only branch replays WAL and reads everything from storage." |
| 1:05–1:25 | `psql` to fix-migration: `ALTER TABLE pgbench_accounts DROP COLUMN filler;` then `bp sql main "SELECT column_name FROM information_schema.columns WHERE table_name = 'pgbench_accounts'"` | "A destructive migration on the branch; main is untouched." |
| 1:25–1:50 | `bp sql main "DROP TABLE pgbench_history"`, `bp points main`, `bp restore main --at "1m ago"`, `bp sql main "SELECT count(*) FROM pgbench_history"` | "Rolling points every minute, kept by tiers. Restore starts the point beside the database and moves the host: no WAL replay." |
| 1:50–2:15 | Stop the clients and switch to the status page: main's idle bar fills, the row turns "hibernated" and the events read "hibernated in … ms". Then `psql "$(bp connect main)" -c "select 1"` and the row turns "running", with "woke after …" | "Idle detection from inside Postgres; the host holds my connection while the machine wakes." Show the wake time. |
| 2:15–2:45 | `agent/fork.ts` table in the README; `bench/results/torture-*.md` | "What a fork inherits: sessions with locks, subscriptions on the parent's slot, archiving into the parent's archive, a synchronous standby that hangs every commit. The agent handles each one in the after-start-from-point hook. Proof: 100 forks under pgbench load, invariant and pg_amcheck with checksums: all clean. With pgbench in a machine of its own, 93 of 93 checked forks clean, the agent ending all 9 inherited sessions in every one and Postgres rolling back 524 transactions caught mid-flight." |
| 2:45–3:00 | The results table | "Numbers measured with `bp bench`. Code, tests and the findings about virtax are in the repo." |
