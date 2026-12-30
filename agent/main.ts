// Entry point of bp-agent. virtax's init runs it inside the machine with the path of its socket as the last argument.

import { serveGuestService } from "virtax";
import { AGENT_VERSION } from "../shared/protocol.ts";
import { Agent } from "./agent.ts";

const agent = new Agent();
agent.start();
const served = await serveGuestService(agent.contract(), { methods: agent.methods() });
process.stderr.write(`bp-agent ${AGENT_VERSION}: serving on ${served.socket}\n`);

const stop = async () => {
  await agent.close();
  await served.close();
  process.exit(0);
};
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
