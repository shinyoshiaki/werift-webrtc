// The steps of native/rust/examples/bench_sctp.rs on Node.js, through the same
// facade. Not a test: from the repository root
//
//   node --disable-warning=ExperimentalWarning --import ./tools/node-ts/register.mjs native/tests/benchSctp.mts

import * as facade from "../entry.sctp.mts";
import { PORT, sctpConfig } from "./sctpUtils.mts";

const ROUNDS = 11;
/** Messages the sender keeps in the library at most. */
const WINDOW = 64;
/** Tags of `SctpOutput`. */
const [ERROR, PACKET, MESSAGE, SEND_RESULT] = [1, 2, 3, 5];

class Pair {
  readonly ids = [true, false].map((client) =>
    facade.sctpNew(sctpConfig(client)),
  );
  now = 1;
  packets = 0;
  sent = 0;
  received = 0;

  constructor() {
    for (const id of [...this.ids].reverse()) {
      facade.sctpStart(id, this.now, PORT);
    }
    this.exchange();
  }

  /** Carries out every output of one side; whether there was any. */
  private carry(from: number) {
    let any = false;
    for (;;) {
      const output = facade.sctpPollOutput(this.ids[from]);
      if (output.length === 0) return any;
      any = true;
      if (output[0] === PACKET) {
        this.packets++;
        facade.sctpPacket(this.ids[1 - from], this.now, output.subarray(5));
      } else if (output[0] === MESSAGE) this.received++;
      else if (output[0] === SEND_RESULT) this.sent++;
      else if (output[0] === ERROR) {
        throw new Error(Buffer.from(output.subarray(5)).toString());
      }
    }
  }

  /** Until nothing is left to do now, the owed SACKs included. */
  private exchange() {
    for (let any = true; any; ) {
      any = false;
      for (const side of [0, 1]) if (this.carry(side)) any = true;
      for (const id of this.ids) {
        const at = facade.sctpPollTimeout(id);
        if (at >= 0 && at <= this.now) {
          facade.sctpTimer(id, this.now);
          any = true;
        }
      }
    }
  }

  /** Sends `count` messages; returns microseconds. */
  run(count: number, size: number) {
    const data = Buffer.alloc(size, 7);
    this.packets = this.sent = this.received = 0;
    let queued = 0;
    const start = performance.now();
    while (this.received < count) {
      for (; queued < count && queued - this.sent < WINDOW; queued++) {
        facade.sctpSend(this.ids[0], this.now, 1, 53, true, -1, -1, data);
      }
      this.exchange();
      this.now += 1;
    }
    return (performance.now() - start) * 1000;
  }
}

console.log(
  "SCTP, both ends on one thread   us per packet   us per message     Mbit/s",
);
for (const [size, count] of [
  [100, 20_000],
  [1000, 10_000],
  [16_384, 1000],
]) {
  const pair = new Pair();
  pair.run(count / 4, size);
  const times = Array.from({ length: ROUNDS }, () => pair.run(count, size));
  const time = times.sort((a, b) => a - b)[ROUNDS >> 1];
  console.log(
    `${size} byte messages`.padEnd(31),
    (time / pair.packets).toFixed(2).padStart(13),
    (time / count).toFixed(2).padStart(16),
    ((count * size * 8) / time).toFixed(0).padStart(10),
  );
}
