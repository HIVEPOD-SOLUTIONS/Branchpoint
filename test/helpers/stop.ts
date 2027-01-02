// A branch or a restore stopped at one of its steps, in this process, as if the `bp` running it had been killed there.

import type { Runner } from "../../src/faults.ts";
import * as ops from "../../src/ops.ts";
import { ownerLabel } from "../../src/vx.ts";

/** The owner a killed `bp` leaves on what it made: a process that does not exist. */
export const GONE = ownerLabel(2_147_483_646);

/** Runs `work` as a `bp` killed just after the step `where`: what it made carries an owner that has gone, and nothing
 * after that step runs, no catch, no cleanup. With `owner`, as a `bp` that still runs and is only paused there. */
export function stoppedAt(base: ops.Ctx, where: string, work: (as: ops.Ctx) => Promise<unknown>, owner = GONE): Promise<"stopped" | "finished"> {
  let reached!: () => void;
  const stopped = new Promise<"stopped">((resolve) => (reached = () => resolve("stopped")));
  const as: ops.Ctx = {
    ...base,
    owner,
    crashpoint: async (at) => {
      if (at !== where) return;
      reached();
      await new Promise(() => {});
    },
  };
  return Promise.race([stopped, work(as).then(() => "finished" as const)]);
}

/** The fault run's runner, in this process: a kill at a step is a stop there, by a `bp` that has gone. A kill at a
 * random moment is not tried: the operation finishes. */
export const inProcessRunner = (base: ops.Ctx): Runner => ({
  async run(op, crashAt) {
    const work = (as: ops.Ctx) => (op.kind === "branch" ? ops.branch(as, op.parent, op.name) : ops.restore(as, op.name, { point: op.point }));
    const how = await stoppedAt(base, crashAt ?? "", work).then((ended) => (ended === "stopped" ? "killed" : "finished") as "killed" | "finished", () => "failed" as const);
    return { how, ms: 1, said: "" };
  },
});
