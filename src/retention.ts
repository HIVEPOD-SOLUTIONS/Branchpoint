// Which rolling points to let go of.
//
// A spec is a list of tiers, youngest first: "60m,24h,7d" keeps every point of the last 60 minutes, then one point per
// hour for 24 hours, then one point per day for 7 days. A tier's unit says how sparse it is: s or m keeps every point,
// h one per hour, d one per day, w one per week. A point older than the last tier goes.

import { parseDuration } from "./units.ts";

export interface Tier {
  /** How far back the tier reaches, from now. */
  reach: number;
  /** One point is kept per bucket of this width; 0 keeps every point. */
  every: number;
}

export interface RetainedPoint {
  id: string;
  at: number;
  /** Pinned by a person: never let go. */
  pinned?: boolean;
  /** Something else needs it, such as a branch started from it. */
  needed?: boolean;
}

const buckets: Record<string, number> = { s: 0, m: 0, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

export function parseRetention(spec: string): Tier[] {
  const tiers = spec
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const unit = /([smhdw])$/.exec(part)?.[1];
      const reach = parseDuration(part);
      if (unit === undefined || reach === null) throw new Error(`"${part}" is not a retention tier: write it as 60m, 24h or 7d`);
      return { reach, every: buckets[unit]! };
    });
  for (let index = 1; index < tiers.length; index += 1) {
    if (tiers[index]!.reach <= tiers[index - 1]!.reach) throw new Error(`the tiers of "${spec}" must reach further back one after the other`);
  }
  return tiers;
}

/** The ids of the points to remove. The newest point is always kept, whatever its age. */
export function expired(points: readonly RetainedPoint[], tiers: readonly Tier[], now: number): string[] {
  const newestFirst = [...points].sort((a, b) => b.at - a.at);
  const kept = new Set<string>();
  const taken = new Set<string>();
  if (newestFirst[0]) kept.add(newestFirst[0].id);
  for (const point of newestFirst) {
    if (point.pinned || point.needed) {
      kept.add(point.id);
      continue;
    }
    const age = now - point.at;
    const tierIndex = tiers.findIndex((tier) => age <= tier.reach);
    if (tierIndex < 0) continue;
    const tier = tiers[tierIndex]!;
    if (tier.every === 0) {
      kept.add(point.id);
      continue;
    }
    // Newest first, so the first point seen in a bucket is the one kept for it.
    const bucket = `${tierIndex}:${Math.floor(point.at / tier.every)}`;
    if (!taken.has(bucket)) {
      taken.add(bucket);
      kept.add(point.id);
    }
  }
  return newestFirst.filter((point) => !kept.has(point.id)).map((point) => point.id);
}
