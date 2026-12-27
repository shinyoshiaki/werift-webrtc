/**
 * An association of the product facade with the SCTP of `werift-sctp`, the
 * current one and the one frozen before the split (`packages/sctp/tests/
 * baseline`), over a path that loses, repeats and reorders packets. Whatever
 * both sides send reliably arrives once, unchanged and, if ordered, in order;
 * what has a limit arrives in order or not at all; every send of the facade
 * ends with one result; stream resets are reported on both sides, also when
 * messages are sent on the stream before the reset completes; damaged and
 * foreign packets change nothing.
 *
 * An association gives up after a number of lost packets in a row, and backs
 * off up to a minute. That is correct but not what this test is about, so the
 * handshake loses at most HANDSHAKE_LOSSES packets and the path stops losing
 * packets before the deliveries are checked.
 *
 * CI defaults: 60 seeds, 40 steps. Variables: WERIFT_NATIVE_SCTP_INTEROP_SEED,
 * _SEEDS, _STEPS.
 */
import { describe, expect, test, vi } from "vitest";
import {
  type SeededRandom,
  seededRandom,
} from "../../../../packages/pbt/src/random.ts";
import {
  propertyOptions,
  propertySeeds,
} from "../../../../packages/pbt/src/seeds.ts";
import { SCTP } from "../../../../packages/sctp/src/index.ts";
import type { Transport } from "../../../../packages/sctp/src/transport.ts";
import { SCTP as BaselineSCTP } from "../../../../packages/sctp/tests/baseline/sctp.ts";
import { VirtualClock } from "../../../../packages/sctp/tests/pbt/associationOracle/clock.ts";
import { entropy } from "../../../../packages/sctp/tests/pbt/associationOracle/entropy.ts";
import { FacadeSctp, PORT, type SctpOutput } from "../../sctpUtils.mts";

vi.mock("crypto", async (importOriginal) => {
  const { randomBytesFromSeed } = await import(
    "../../../../packages/sctp/tests/pbt/associationOracle/entropy.ts"
  );
  return {
    ...(await importOriginal<typeof import("crypto")>()),
    randomBytes: (size: number) => randomBytesFromSeed(size),
  };
});

const PPID = 53;
/** The delivery of each stream, the same on both sides. */
const STREAMS = [
  { ordered: true },
  { ordered: true },
  { ordered: false },
  { ordered: true, maxRetransmits: 0 },
  { ordered: true, lifetime: 80 },
];
const RELIABLE = [0, 1, 2];
const HANDSHAKE_LOSSES = 3;

type Message = { streamId: number; number: number; text: string };

const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_NATIVE_SCTP_INTEROP",
  { seeds: 60, steps: 40 },
);
const covered: Record<string, number> = {};
const count = (what: string) => {
  covered[what] = (covered[what] ?? 0) + 1;
};

class World {
  readonly clock = new VirtualClock();
  readonly random: SeededRandom;
  readonly path: { loss: number; duplicate: number; jitter: number };
  readonly native: FacadeSctp;
  readonly js: SCTP | BaselineSCTP;
  readonly jsTransport: Transport;
  /** What each side sent and received. */
  readonly sent = { native: [] as Message[], js: [] as Message[] };
  readonly got = { native: [] as Message[], js: [] as Message[] };
  readonly states = { native: [] as string[], js: [] as string[] };
  readonly resets = { native: [] as string[], js: [] as string[] };
  readonly results = new Map<number, string[]>();
  readonly sendIds: number[] = [];
  /** Streams the facade was asked to reset, until it reports the reset. */
  readonly resetting = new Set<number>();
  /** How many packets the path may still lose. */
  lossesLeft = HANDSHAKE_LOSSES;
  errors = 0;
  private readonly flying: { at: number; order: number; run: () => void }[] =
    [];
  private order = 0;

  constructor(seed: number) {
    this.clock.install(Date.UTC(2026, 0, 1));
    this.random = seededRandom(seed);
    entropy.random = seededRandom(seed * 7 + 1);
    const { random } = this;
    this.path = {
      loss: random.pick([0, 0.05, 0.2]),
      duplicate: random.pick([0, 0.2]),
      jitter: random.pick([0, 3, 30]),
    };
    const nativeIsClient = random.chance(0.5);
    // Another origin than the clock of the JavaScript side.
    this.native = new FacadeSctp(nativeIsClient, () => this.clock.now + 7_000);
    this.jsTransport = {
      send: async (packet) => this.fly(packet, (data) => this.toNative(data)),
      close: () => {},
    };
    const Implementation = random.chance(0.5) ? SCTP : BaselineSCTP;
    count(Implementation === SCTP ? "current" : "baseline");
    count(nativeIsClient ? "nativeClient" : "nativeServer");
    this.js = nativeIsClient
      ? Implementation.server(this.jsTransport, PORT)
      : Implementation.client(this.jsTransport, PORT);
    this.js.onReceive.subscribe((streamId, ppid, data) =>
      this.receive("js", streamId, ppid, data),
    );
    this.js.onReconfigStreams.subscribe((ids, direction) =>
      this.resets.js.push(...ids.map((id) => `${direction} ${id}`)),
    );
    for (const state of ["connecting", "connected", "closed"] as const) {
      this.js.stateChanged[state].subscribe(() => this.states.js.push(state));
    }
  }

  private receive(
    side: "native" | "js",
    streamId: number,
    ppid: number,
    data: Buffer,
  ) {
    expect(ppid).toBe(PPID);
    this.got[side].push({
      streamId,
      number: data.readUInt32BE(0),
      text: data.toString("latin1"),
    });
  }

  private fly(packet: Buffer, deliver: (data: Buffer) => void) {
    const { random } = this;
    const throwOne = (data: Buffer) =>
      this.flying.push({
        at: this.clock.now + 5 + random.int(0, this.path.jitter + 1),
        order: this.order++,
        run: () => deliver(data),
      });
    if (random.chance(this.path.loss) && this.lossesLeft > 0) {
      this.lossesLeft--;
      count("lost");
      return;
    }
    throwOne(Buffer.from(packet));
    if (random.chance(this.path.duplicate)) throwOne(Buffer.from(packet));
    if (random.chance(0.05)) {
      // A copy with one byte changed: its checksum is wrong.
      const copy = Buffer.from(packet);
      copy[random.int(0, copy.length)] ^= random.int(1, 256);
      throwOne(copy);
    }
  }

  private toNative(data: Buffer) {
    expect([0, -1]).toContain(this.native.packet(data));
    this.carry();
  }

  /** Acts on the outputs of the facade. */
  carry() {
    for (const output of this.native.outputs()) this.act(output);
  }

  private act(output: SctpOutput) {
    switch (output.type) {
      case "packet":
        this.fly(output.data, (data) => this.jsTransport.onData?.(data));
        break;
      case "message":
        this.receive("native", output.streamId, output.ppid, output.data);
        break;
      case "state":
        this.states.native.push(output.state);
        break;
      case "sendResult":
        this.results.set(output.id, [
          ...(this.results.get(output.id) ?? []),
          output.result,
        ]);
        count(output.result);
        break;
      case "streamReset":
        this.resets.native.push(`${output.direction} ${output.streamId}`);
        if (output.direction === "outgoing") {
          this.resetting.delete(output.streamId);
        }
        break;
      case "error":
        this.errors++;
        count("error");
        break;
    }
  }

  send(side: "native" | "js", streamId: number, size: number) {
    const sent = this.sent[side];
    const data = Buffer.alloc(Math.max(4, size), sent.length);
    data.writeUInt32BE(sent.length, 0);
    sent.push({
      streamId,
      number: sent.length,
      text: data.toString("latin1"),
    });
    const { ordered, lifetime, maxRetransmits } = STREAMS[streamId];
    if (side === "native") {
      if (this.resetting.has(streamId)) count("nativeSendDuringReset");
      const id = this.native.send(streamId, PPID, data, STREAMS[streamId]);
      expect(id).toBeGreaterThan(0);
      this.sendIds.push(id);
      this.carry();
      return;
    }
    if (this.js.reconfigRequest?.streams.includes(streamId)) {
      count("jsSendDuringReset");
    }
    void this.js.send(streamId, PPID, data, {
      ordered,
      expiry: lifetime === undefined ? undefined : Date.now() + lifetime,
      maxRetransmits,
    });
  }

  async reset(side: "native" | "js", streamId: number) {
    if (side === "native") {
      this.resetting.add(streamId);
      expect(this.native.resetStreams([streamId])).toBe(0);
      this.carry();
      return;
    }
    this.js.reconfigQueue.push(streamId);
    await this.js.transmitReconfigRequest();
  }

  /** Long enough for everything to arrive, at last without loss. */
  async settle() {
    const { loss } = this.path;
    await this.pass(60_000);
    this.path.loss = 0;
    await this.pass(300_000);
    this.path.loss = loss;
  }

  async pass(ms: number) {
    const until = this.clock.now + ms;
    await this.clock.endTurn();
    for (;;) {
      this.flying.sort((x, y) => x.at - y.at || x.order - y.order);
      const packet = this.flying[0]?.at ?? Number.POSITIVE_INFINITY;
      const timer = this.clock.nextTimerAt;
      const native = this.native.timeout - 7_000;
      const at = Math.max(this.clock.now, Math.min(packet, timer, native));
      if (at > until) break;
      this.clock.now = at;
      if (packet <= at) this.flying.shift()!.run();
      else if (native <= at) {
        expect(this.native.timer()).toBe(0);
        this.carry();
      } else {
        await this.clock.runTimerAt(at);
        continue;
      }
      await this.clock.endTurn();
    }
    this.clock.now = until;
  }
}

/** Every message sent on the stream, or what arrived of it, by number. */
const on = (messages: Message[], streamId: number) =>
  messages.filter((message) => message.streamId === streamId);

function expectDelivered(world: World, what: string) {
  for (const [from, to] of [
    ["native", "js"],
    ["js", "native"],
  ] as const) {
    for (const [streamId, { ordered }] of STREAMS.entries()) {
      const sent = on(world.sent[from], streamId);
      const got = on(world.got[to], streamId);
      if (!ordered) got.sort((x, y) => x.number - y.number);
      const expected = RELIABLE.includes(streamId)
        ? sent
        : sent.filter((m) => got.some((other) => other.number === m.number));
      expect(got, `${what}: ${from} stream ${streamId}`).toEqual(expected);
      if (got.length < sent.length) count("gaveUp");
    }
  }
}

describe(
  "SCTP of the product facade with the JavaScript SCTP",
  propertyOptions(60_000),
  () => {
    test.each(cases)(
      title("messages, results and resets survive the path"),
      async ({ seed }) => {
        // Arrange: ABI 越しの association と JS の SCTP を、同じ仮想時刻でつなぐ
        const world = new World(seed);
        try {
          const { random, native, js } = world;
          const start = [
            () => {
              expect(native.start()).toBe(0);
              world.carry();
            },
            () => void js.start(PORT),
          ];
          if (random.chance(0.5)) start.reverse();
          for (const run of start) {
            run();
            await world.pass(random.pick([0, 20]));
          }
          await world.pass(60_000);
          expect(world.states.native).toEqual(["connecting", "connected"]);
          expect(js.state).toBe("connected");

          world.lossesLeft = Number.POSITIVE_INFINITY;

          // Act: 両側から、種類と大きさを混ぜて送る。途中で stream をリセットし、
          // その完了を待たずに送り続ける
          const asked: ["native" | "js", number][] = [];
          for (let step = 0; step < steps; step++) {
            if (random.chance(0.15)) {
              const side = random.pick(["native", "js"] as const);
              const streamId = random.int(0, STREAMS.length);
              asked.push([side, streamId]);
              await world.reset(side, streamId);
              if (random.chance(0.5)) world.send(side, streamId, 100);
            }
            const messages = random.chance(0.2) ? random.int(2, 12) : 1;
            for (let i = 0; i < messages; i++) {
              world.send(
                random.pick(["native", "js"]),
                random.int(0, STREAMS.length),
                random.chance(0.75)
                  ? random.int(0, 300)
                  : random.int(1000, 6000),
              );
            }
            await world.pass(random.pick([0, 1, 10, 30, 120, 1_100]));
          }
          await world.settle();

          // Assert: 頼んだリセットは、両側に通知されている
          for (const [side, streamId] of asked) {
            const other = side === "native" ? "js" : "native";
            expect(world.resets[side]).toContain(`outgoing ${streamId}`);
            expect(world.resets[other]).toContain(`incoming ${streamId}`);
          }

          // Assert: 信頼性のあるものは 1 回ずつ、制限のあるものは順序を保って届く
          expectDelivered(world, "with resets on the way");

          // Act: それぞれが 1 本ずつ stream をリセットし、終わってからまた送る
          world.resets.native.length = 0;
          world.resets.js.length = 0;
          await world.reset("native", 0);
          await world.reset("js", 1);
          await world.settle();
          for (const side of ["native", "js"] as const) {
            for (const streamId of RELIABLE) world.send(side, streamId, 2_000);
          }
          await world.settle();

          // Assert: リセットは両側に通知され、その後のメッセージも届く。受けた側は、
          // 自分も送っていた stream なら自分の向きもリセットする（RFC 8831）
          for (const [side, own, other] of [
            ["native", 0, 1],
            ["js", 1, 0],
          ] as const) {
            const resets = new Set(world.resets[side]);
            expect(resets).toContain(`outgoing ${own}`);
            expect(resets).toContain(`incoming ${other}`);
            for (const extra of [`outgoing ${other}`, `incoming ${own}`]) {
              if (resets.delete(extra)) count("mirrored");
            }
            expect(resets.size).toBe(2);
          }
          expectDelivered(world, "after the resets");

          // Assert: ABI 越しの送信は、どれも結果が 1 つだけ返る
          expect(world.results.size).toBe(world.sendIds.length);
          for (const id of world.sendIds) {
            expect(world.results.get(id), `send ${id}`).toHaveLength(1);
          }

          // Act: ABI 側を中断する
          world.path.loss = 0;
          expect(native.abort()).toBe(0);
          world.carry();
          await world.pass(1_000);

          // Assert: 両側が closed になり、timer が残らない
          expect(world.states.native.at(-1)).toBe("closed");
          expect(js.state).toBe("closed");
          expect(native.timeout).toBe(Number.POSITIVE_INFINITY);
        } finally {
          world.native.free();
          world.clock.uninstall();
        }
      },
    );

    test.skipIf(seedSelected)("the seeds cover every kind of input", () => {
      // Assert: 比較の前提となる事象が起きている
      for (const what of [
        "current",
        "baseline",
        "nativeClient",
        "nativeServer",
        "lost",
        "error",
        "sent",
        "abandoned",
        "gaveUp",
        "mirrored",
        "nativeSendDuringReset",
        "jsSendDuringReset",
      ]) {
        expect(covered[what] ?? 0, what).toBeGreaterThan(0);
      }
    });
  },
);
