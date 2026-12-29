/**
 * The SCTP exports of the product facade against input no peer or host should
 * give. scriptc aborts the process when an exception leaves an export, so each
 * of them has to come back as a result code or an `error` output.
 */
import { expect, test } from "vitest";
import { crc32c } from "../../packages/common/src/crc32c.ts";
import { seededRandom } from "../../packages/pbt/src/random.ts";
import * as facade from "../entry.sctp.mts";
import { FacadeSctp, PORT, sctpConfig } from "./sctpUtils.mts";

const OK = 0;
const FAILED = -1;
const UNKNOWN_SESSION = -2;
const INVALID_ARGUMENT = -3;

/** Two associations with the packets each side has sent. */
function arrangePair() {
  let now = 1;
  const clock = () => now;
  const pair = [new FacadeSctp(true, clock), new FacadeSctp(false, clock)];
  const recorded: Buffer[] = [];
  const exchange = () => {
    for (let quiet = false; !quiet; ) {
      quiet = true;
      for (const [i, from] of pair.entries()) {
        for (const output of from.outputs()) {
          if (output.type !== "packet") continue;
          quiet = false;
          recorded.push(output.data);
          expect(pair[1 - i].packet(output.data)).toBe(OK);
        }
      }
    }
  };
  for (const side of [...pair].reverse()) expect(side.start()).toBe(OK);
  exchange();
  return {
    client: pair[0],
    server: pair[1],
    recorded,
    exchange,
    pass: (ms: number) => {
      now += ms;
    },
  };
}

function withChecksum(packet: Buffer) {
  packet.writeUInt32LE(0, 8);
  packet.writeUInt32LE(crc32c(packet), 8);
  return packet;
}

test("a session that does not exist, or was freed, is refused by every input", () => {
  // Arrange
  const { client, server } = arrangePair();
  client.free();
  server.free();
  // Act / Assert: 入力はすべて「存在しない」を返し、出力も時刻もない
  for (const id of [client.id, 0, -1, Number.NaN]) {
    const data = Buffer.alloc(2);
    for (const code of [
      facade.sctpStart(id, 1, PORT),
      facade.sctpPacket(id, 1, data),
      facade.sctpSend(id, 1, 0, 0, true, -1, -1, data),
      facade.sctpResetStreams(id, 1, data),
      facade.sctpTimer(id, 1),
      facade.sctpAbort(id, 1),
    ]) {
      expect(code).toBe(UNKNOWN_SESSION);
    }
    expect(facade.sctpPollOutput(id)).toHaveLength(0);
    expect(facade.sctpPollTimeout(id)).toBe(-1);
    facade.sctpFree(id);
  }
});

test("a bad configuration gives no session and a message", () => {
  // Arrange: 途中で切れたもの、余分のあるもの、小さすぎる MTU
  const smallMtu = Buffer.concat([
    sctpConfig(true).subarray(0, 3),
    Buffer.from([1, 0, 0, 0, 20]),
  ]);
  for (const config of [
    Buffer.alloc(0),
    sctpConfig(true).subarray(0, 3),
    Buffer.concat([sctpConfig(true), Buffer.alloc(1)]),
    smallMtu,
  ]) {
    // Act / Assert: 0 が返り、理由が読める
    expect(facade.sctpNew(config)).toBe(0);
    expect(facade.nativeLastError()).not.toBe("");
  }
});

test("an argument out of range is refused and changes nothing", () => {
  // Arrange
  const { client, server, exchange } = arrangePair();
  const { id } = client;
  const data = Buffer.from("data");
  // Act / Assert: 時刻・stream・PPID・port・一覧の長さ
  for (const code of [
    facade.sctpTimer(id, -1),
    facade.sctpTimer(id, Number.NaN),
    facade.sctpTimer(id, Number.POSITIVE_INFINITY),
    facade.sctpPacket(id, -1, data),
    facade.sctpStart(id, 1, 0),
    facade.sctpStart(id, 1, 0x1_0000),
    facade.sctpSend(id, 1, 0x1_0000, 0, true, -1, -1, data),
    facade.sctpSend(id, 1, 0x1_0000, 0, true, -1, -1, Buffer.alloc(0)),
    facade.sctpSend(id, 1, 0, -1, true, -1, -1, Buffer.alloc(0)),
    facade.sctpResetStreams(id, 1, Buffer.alloc(3)),
  ]) {
    expect(code).toBe(INVALID_ARGUMENT);
  }
  expect(client.outputs()).toEqual([]);
  // Assert: その後の送信は届く
  expect(client.send(1, 51, data, { ordered: true })).toBeGreaterThan(0);
  const [result, packet] = client.outputs().reverse();
  expect(result.type).toBe("sendResult");
  if (packet.type !== "packet") throw new Error("no packet");
  server.packet(packet.data);
  expect(server.outputs()).toContainEqual({
    type: "message",
    streamId: 1,
    ppid: 51,
    data,
  });
  exchange();
  client.free();
  server.free();
});

test("a malformed packet never throws out of the library", () => {
  // Arrange: ハンドシェイク・DATA・リセットのパケットを記録する
  const random = seededRandom(1);
  const origin = arrangePair();
  for (let i = 0; i < 8; i++) {
    origin.client.send(i % 3, 51, Buffer.alloc(i * 300), {
      ordered: i % 2 > 0,
    });
    origin.exchange();
    origin.pass(10);
  }
  origin.client.resetStreams([1, 2]);
  origin.exchange();
  origin.pass(1_000);
  origin.client.timer();
  origin.server.timer();
  origin.exchange();
  expect(origin.recorded.length).toBeGreaterThan(12);
  let failed = 0;

  for (const packet of origin.recorded) {
    for (let i = 0; i < 40; i++) {
      // Arrange: 途中で切る・後ろに足す・1 バイト変える。チェックサムは正しくする
      const kind = random.int(0, 3);
      let damaged: Buffer = Buffer.from(packet);
      if (kind === 0)
        damaged = damaged.subarray(0, random.int(0, damaged.length));
      if (kind === 1) damaged = Buffer.concat([damaged, Buffer.alloc(3, 1)]);
      if (kind === 2) {
        // Not the length fields: a length of 0 is another ticket.
        const at = random.pick([12, 13, random.int(16, damaged.length + 1)]);
        if (at < damaged.length && damaged[at] !== 0) damaged[at] ^= 0x80;
      }
      if (damaged.length >= 12) damaged = withChecksum(damaged);
      const { client, server } = arrangePair();
      for (const target of [client, server]) {
        // Act: 相手の verification tag に合わせずに、そのまま渡す
        const code = target.packet(damaged);
        // Assert: 結果コードで返り、失敗なら error の出力が 1 つある
        expect([OK, FAILED]).toContain(code);
        const errors = target.outputs().filter((o) => o.type === "error");
        expect(errors.length > 0).toBe(code === FAILED);
        if (code === FAILED) failed++;
        target.free();
      }
    }
  }
  expect(failed).toBeGreaterThan(0);
});

test("what an input did before it failed is reported before the error", () => {
  // Arrange: メッセージの後ろに、読めない RE-CONFIG が付いたパケット
  const { client, server } = arrangePair();
  const data = Buffer.from("before the error");
  expect(client.send(1, 53, data, { ordered: true })).toBeGreaterThan(0);
  const sent = client.outputs().find((output) => output.type === "packet");
  if (sent?.type !== "packet") throw new Error("no packet");
  // A Re-configuration Response without its fields.
  const broken = Buffer.from([130, 0, 0, 8, 0, 16, 0, 4]);
  const packet = withChecksum(Buffer.concat([sent.data, broken]));

  // Act: 渡して、出力をすべて取り出す
  const code = server.packet(packet);
  const outputs = server.outputs();

  // Assert: メッセージが先で、error はその後に 1 つだけ出る
  expect(code).toBe(FAILED);
  expect(
    outputs.map(({ type }) => type).filter((type) => type !== "packet"),
  ).toEqual(["message", "error"]);
  client.free();
  server.free();
});
