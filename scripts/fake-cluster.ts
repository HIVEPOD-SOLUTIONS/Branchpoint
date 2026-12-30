// A stand-in virtax cluster on 127.0.0.1:7400, to try `bp` and its CLI without KVM: virtax's own fake control plane
// (`virtax/testing`) with a simulated bp-agent behind its guest channel. Nothing runs inside the machines.
//
//   bun scripts/fake-cluster.ts &
//   VIRTAX_API=127.0.0.1 BP_HOME=/tmp/bp-fake node dist/bp.js init --domain db.test

import { simControl } from "../test/helpers/sim.ts";

const port = Number(process.env["PORT"] ?? 7400);
// LIVELY=1: databases named quiet… or staging… go idle, the others have clients and a moving WAL (for the status page).
const { control } = await simControl({ port, dial: false, lively: process.env["LIVELY"] === "1" });
process.stderr.write(`fake virtax control plane on 127.0.0.1:${control.server.port} (bp-agent simulated, guest service named "metrics")\n`);
process.on("SIGINT", () => void control.close().then(() => process.exit(0)));
process.on("SIGTERM", () => void control.close().then(() => process.exit(0)));
