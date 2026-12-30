// A stand-in virtax cluster on <ADDRESS>:7400 (127.0.0.1 unless given), to try `bp` and its CLI without KVM: virtax's
// own fake control plane (`virtax/testing`) with a simulated bp-agent behind its guest channel. Nothing runs inside
// the machines. The SDK always dials port 7400, so a second fake runs on another loopback address, such as 127.0.0.2.
// It runs on Node, bundled (`bun run build:fake`): Bun's HTTP/2 server sends frames Node's client counts as invalid,
// and Node's client drops the connection every few hundred calls.
//
//   node dist/fake-cluster.js &
//   VIRTAX_API=127.0.0.1 BP_HOME=/tmp/bp-fake bin/bp init --domain db.test

import { simControl } from "../test/helpers/sim.ts";

const address = process.env["ADDRESS"] ?? "127.0.0.1";
const port = Number(process.env["PORT"] ?? 7400);
// LIVELY=1: databases named quiet… or staging… go idle, the others have clients and a moving WAL (for the status page).
const { control } = await simControl({ address, port, dial: false, lively: process.env["LIVELY"] === "1" });
process.stderr.write(`fake virtax control plane on ${address}:${control.server.port} (bp-agent simulated, guest service named "metrics")\n`);
process.on("SIGINT", () => void control.close().then(() => process.exit(0)));
process.on("SIGTERM", () => void control.close().then(() => process.exit(0)));
