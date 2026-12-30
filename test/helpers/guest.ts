// Talks to a guest service's socket the way virtax's init does: Configure and Hook of virtax.init.Guest, encoded by
// hand (three fields), and the service's own methods as raw bytes.

import * as grpc from "@grpc/grpc-js";

const raw = {
  requestSerialize: (value: Uint8Array) => Buffer.from(value),
  requestDeserialize: (bytes: Buffer) => new Uint8Array(bytes),
  responseSerialize: (value: Uint8Array) => Buffer.from(value),
  responseDeserialize: (bytes: Buffer) => new Uint8Array(bytes),
};

function varint(value: number): number[] {
  const out: number[] = [];
  while (value > 0x7f) {
    out.push((value & 0x7f) | 0x80);
    value >>>= 7;
  }
  out.push(value);
  return out;
}

function text(field: number, value: string): number[] {
  const bytes = [...new TextEncoder().encode(value)];
  return [(field << 3) | 2, ...varint(bytes.length), ...bytes];
}

const hooks = { "before-capture": 0, "after-start-from-point": 1, "after-wake": 2 } as const;

export class GuestSocket {
  private readonly client: grpc.Client;

  constructor(socket: string) {
    this.client = new grpc.Client(`unix://${socket}`, grpc.credentials.createInsecure());
  }

  call(method: string, request: Uint8Array, deadlineMs = 20_000): Promise<Uint8Array> {
    return new Promise((resolve, reject) =>
      this.client.makeUnaryRequest(method, raw.requestSerialize, raw.responseDeserialize, request, { deadline: Date.now() + deadlineMs }, (error, answer) =>
        error ? reject(error) : resolve(answer!),
      ),
    );
  }

  configure(config: unknown, machine: string, why: "started" | "config-changed"): Promise<Uint8Array> {
    const body = [...text(1, JSON.stringify(config)), ...text(2, machine), 0x18, why === "started" ? 0 : 1];
    return this.call("/virtax.init.Guest/Configure", new Uint8Array(body));
  }

  /** Answers with how long the hook took, as init would wait for it. */
  async hook(moment: keyof typeof hooks): Promise<number> {
    const started = performance.now();
    await this.call("/virtax.init.Guest/Hook", new Uint8Array([0x08, hooks[moment]]), 5_000);
    return performance.now() - started;
  }

  close(): void {
    this.client.close();
  }
}
