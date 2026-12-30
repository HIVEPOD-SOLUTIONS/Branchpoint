// `bp proxy`: a local port for a database, carried over the control API's tunnel into the machine. It needs no DNS,
// no public port and no TLS, and it wakes a hibernated database when a client connects, like a --wakes host does.

import { createServer, type Server, type Socket } from "node:net";
import type { Ctx } from "./ops.ts";
import { database } from "./vx.ts";

export interface ProxyEvents {
  onConnection?: (info: { db: string; woke: boolean; wakeMs: number | null; openMs: number }) => void;
  onError?: (error: unknown) => void;
}

export function proxy(ctx: Ctx, name: string, listen: { host: string; port: number }, events: ProxyEvents = {}): Server {
  const server = createServer((socket) => {
    socket.pause();
    void carry(ctx, name, socket, events).catch((error: unknown) => {
      events.onError?.(error);
      socket.destroy();
    });
  });
  server.listen(listen.port, listen.host);
  return server;
}

async function carry(ctx: Ctx, name: string, socket: Socket, events: ProxyEvents): Promise<void> {
  const started = performance.now();
  // Looked up for each connection: a restore puts the database on another machine.
  let db = await database(ctx.client, name);
  let wakeMs: number | null = null;
  if (db.machine.phase === "hibernated") {
    const waking = performance.now();
    await ctx.client.machine.wake(db.machine, { wait: true });
    wakeMs = performance.now() - waking;
    db = await database(ctx.client, name);
  }
  const tunnel = await ctx.client.machine.tunnel(db.machine, 5432);
  events.onConnection?.({ db: name, woke: wakeMs !== null, wakeMs, openMs: performance.now() - started });

  let writing = Promise.resolve();
  socket.on("data", (chunk: Buffer) => {
    socket.pause();
    writing = writing.then(() => tunnel.write(new Uint8Array(chunk))).then(() => void socket.resume(), () => void socket.destroy());
  });
  socket.on("end", () => void writing.then(() => tunnel.end()).catch(() => {}));
  socket.on("close", () => void tunnel.close().catch(() => {}));
  socket.on("error", () => void tunnel.close().catch(() => {}));
  socket.resume();

  try {
    for await (const chunk of tunnel.output) {
      if (!socket.write(chunk)) await new Promise((resolve) => socket.once("drain", resolve));
    }
    socket.end();
  } catch {
    socket.destroy();
  }
}
