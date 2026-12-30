// A machine's memory as its host sees it. virtax runs one VMM process per machine and exports nothing per machine, so
// when `bp bench` runs on the worker itself it reads the VMM's own accounting from /proc. Machines started from one
// point share its memory copy-on-write: Pss splits each shared page between the processes that map it, and
// Private_Dirty is what a machine has written for itself.

import { readFileSync, readdirSync } from "node:fs";

export interface VmmMemory {
  pid: number;
  rss: number;
  pss: number;
  shared: number;
  privateDirty: number;
}

export function vmmMemory(machineId: string): VmmMemory | null {
  let entries: string[];
  try {
    entries = readdirSync("/proc").filter((entry) => /^\d+$/.test(entry));
  } catch {
    return null;
  }
  for (const entry of entries) {
    try {
      const cmdline = readFileSync(`/proc/${entry}/cmdline`, "utf8");
      if (!cmdline.includes(machineId) || !/vmm/i.test(cmdline)) continue;
      const rollup = readFileSync(`/proc/${entry}/smaps_rollup`, "utf8");
      const kib = (key: string) => Number(new RegExp(`^${key}:\\s+(\\d+) kB`, "m").exec(rollup)?.[1] ?? 0) * 1024;
      return {
        pid: Number(entry),
        rss: kib("Rss"),
        pss: kib("Pss"),
        shared: kib("Shared_Clean") + kib("Shared_Dirty"),
        privateDirty: kib("Private_Dirty"),
      };
    } catch {
      // Gone meanwhile, or not ours to read: bench says to run it with sudo for these numbers.
    }
  }
  return null;
}
