// Durations, sizes and moments as people type them.

const durationUnits: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };

/** "30s", "5m", "1h30m", "7d" → milliseconds; "off", "never", "0" → null. */
export function parseDuration(text: string): number | null {
  const value = text.trim().toLowerCase();
  if (["off", "never", "none", "0", ""].includes(value)) return null;
  const parts = [...value.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d|w)/g)];
  if (parts.length === 0 || parts.map((part) => part[0]).join("") !== value) throw new Error(`"${text}" is not a duration: write it as 30s, 5m, 1h or 7d`);
  return parts.reduce((total, [, amount, unit]) => total + Number(amount) * durationUnits[unit!]!, 0);
}

export function formatDuration(ms: number | null): string {
  if (ms === null) return "off";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${trim(ms / 1_000)}s`;
  if (ms < 3_600_000) return `${trim(ms / 60_000)}m`;
  if (ms < 86_400_000) return `${trim(ms / 3_600_000)}h`;
  return `${trim(ms / 86_400_000)}d`;
}

const trim = (value: number) => (Number.isInteger(value) ? String(value) : value.toFixed(1));

const sizeUnits: Record<string, number> = { b: 1, k: 1024, kb: 1024, kib: 1024, m: 1024 ** 2, mb: 1024 ** 2, mib: 1024 ** 2, g: 1024 ** 3, gb: 1024 ** 3, gib: 1024 ** 3, t: 1024 ** 4, tb: 1024 ** 4, tib: 1024 ** 4 };

/** "512MiB", "1G", "10GiB" → bytes, in powers of 1024 as virtax counts them. */
export function parseSize(text: string): number {
  const match = /^\s*(\d+(?:\.\d+)?)\s*([a-z]*)\s*$/i.exec(text);
  const unit = sizeUnits[(match?.[2] ?? "").toLowerCase() || "b"];
  if (!match || unit === undefined) throw new Error(`"${text}" is not a size: write it as 512MiB or 10GiB`);
  return Math.round(Number(match[1]) * unit);
}

export function formatSize(bytes: number | undefined): string {
  if (bytes === undefined) return "-";
  const sign = bytes < 0 ? "-" : "";
  let value = Math.abs(bytes);
  for (const unit of ["B", "KiB", "MiB", "GiB", "TiB"]) {
    if (value < 1024 || unit === "TiB") return `${sign}${unit === "B" ? value : value.toFixed(value < 10 ? 2 : 1)} ${unit}`;
    value /= 1024;
  }
  return `${bytes} B`;
}

/**
 * A moment to restore or branch to: "12:02" or "12:02:30" (today, or yesterday when that is still to come), an ISO
 * time ("2026-12-30T12:02:00Z"), or a time ago ("5m", "5m ago", "-5m").
 */
export function parseMoment(text: string, now = new Date()): Date {
  const value = text.trim();
  const ago = /^-?\s*((?:\d+(?:\.\d+)?(?:ms|s|m|h|d|w))+)(?:\s+ago)?$/i.exec(value);
  if (ago) return new Date(now.getTime() - (parseDuration(ago[1]!) ?? 0));
  const clock = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (clock) {
    const at = new Date(now);
    at.setHours(Number(clock[1]), Number(clock[2]), Number(clock[3] ?? 0), 0);
    if (at.getTime() > now.getTime()) at.setDate(at.getDate() - 1);
    return at;
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) throw new Error(`"${text}" is not a moment: write 12:02, 2026-12-30T12:02:00Z or 5m ago`);
  return new Date(parsed);
}

/** A local time a person reads: 12:02:31 today, or the date before it otherwise. */
export function formatMoment(at: Date | number, now = new Date()): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString("en-GB", { hour12: false });
  return date.toDateString() === now.toDateString() ? time : `${date.toISOString().slice(0, 10)} ${time}`;
}
