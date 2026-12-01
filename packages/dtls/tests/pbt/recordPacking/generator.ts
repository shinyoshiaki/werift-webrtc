import type { SeededRandom } from "../../../../pbt/src";
import { SessionType } from "../../../src/cipher/suites/abstract";
import { DtlsContext } from "../../../src/context/dtls";
import { TransportContext } from "../../../src/context/transport";
import { Flight } from "../../../src/flight/flight";
import { HandshakeType } from "../../../src/handshake/const";
import { ChangeCipherSpec } from "../../../src/handshake/message/changeCipherSpec";
import { ContentType } from "../../../src/record/const";
import { FragmentedHandshake } from "../../../src/record/message/fragment";
import { DtlsPlaintext } from "../../../src/record/message/plaintext";
import type { Handshake } from "../../../src/typings/domain";
import { RecordingTransport } from "../../utils";

/** Stand-in for the AEAD expansion of a protected record (explicit nonce + tag). */
export const FAKE_AEAD_OVERHEAD = 24;

/** A handshake message of any type and body, as the flights build them. */
export class SyntheticHandshake implements Handshake {
  messageSeq?: number;
  readonly msgType: HandshakeType;
  readonly body: Buffer;
  constructor(msgType: HandshakeType, body: Buffer) {
    this.msgType = msgType;
    this.body = body;
  }
  serialize() {
    return this.body;
  }
  toFragment() {
    return new FragmentedHandshake(
      this.msgType,
      this.body.length,
      this.messageSeq!,
      0,
      this.body.length,
      this.body,
    );
  }
}

/** Flight that sends a drawn flight through `Flight.send`, epoch-1 records sealed with a fake AEAD. */
class PackingFlight extends Flight {
  protected sealRecord(record: DtlsPlaintext): Buffer {
    if (record.recordLayerHeader.epoch === 0) return record.serialize();
    const fragment = Buffer.concat([
      record.fragment,
      Buffer.alloc(FAKE_AEAD_OVERHEAD),
    ]);
    return new DtlsPlaintext(
      { ...record.recordLayerHeader, contentLen: fragment.length },
      fragment,
    ).serialize();
  }

  async sendFlight(flight: DrawnFlight, times: number) {
    const datagrams = [this.createPacket(flight.handshakes)];
    if (flight.finished) {
      datagrams.push([
        {
          type: ContentType.changeCipherSpec,
          epoch: this.dtls.epoch,
          fragment: ChangeCipherSpec.createEmpty().serialize(),
        },
      ]);
      this.dtls.epoch = 1;
      datagrams.push(this.createPacket([flight.finished]));
    }
    for (let i = 0; i < times; i++) await this.send(datagrams);
  }
}

export type DrawnFlight = {
  mtu: number;
  handshakes: SyntheticHandshake[];
  finished?: SyntheticHandshake;
};

const UNFRAGMENTED = [
  HandshakeType.client_hello_1,
  HandshakeType.hello_verify_request_3,
];
const FRAGMENTABLE = [
  HandshakeType.server_hello_2,
  HandshakeType.certificate_11,
  HandshakeType.server_key_exchange_12,
  HandshakeType.certificate_request_13,
  HandshakeType.server_hello_done_14,
  HandshakeType.certificate_verify_15,
  HandshakeType.client_key_exchange_16,
];

const body = (random: SeededRandom, length: number) =>
  Buffer.from(Array.from({ length }, () => random.int(0, 256)));

/**
 * A random mtu (the 60 minimum, the range where a ChangeCipherSpec and the
 * Finished just fit or not, typical values, and above 2^14 / the UDP limit)
 * and a random flight: a lone ClientHello / HelloVerifyRequest, or up to five
 * handshake messages of random sizes, optionally ending with a
 * ChangeCipherSpec and a 12-byte epoch-1 Finished.
 */
export const drawFlight = (random: SeededRandom): DrawnFlight => {
  const mtu = random.pick([
    () => 60,
    () => random.int(60, 140),
    () => random.int(140, 1501),
    () => random.int(16_000, 70_001),
  ])();
  if (random.chance(0.2)) {
    return {
      mtu,
      handshakes: [
        new SyntheticHandshake(
          random.pick(UNFRAGMENTED),
          body(random, random.int(40, 400)),
        ),
      ],
    };
  }
  const handshakes = Array.from(
    { length: random.int(1, 6) },
    () =>
      new SyntheticHandshake(
        random.pick(FRAGMENTABLE),
        body(
          random,
          random.chance(0.1) ? random.int(16_000, 40_000) : random.int(0, 3000),
        ),
      ),
  );
  return {
    mtu,
    handshakes,
    finished: random.chance(0.7)
      ? new SyntheticHandshake(HandshakeType.finished_20, body(random, 12))
      : undefined,
  };
};

/** Send a drawn flight `times` times (a resend after the first) and return the datagrams on the wire. */
export const sendDrawnFlight = async (flight: DrawnFlight, times: number) => {
  const socket = new RecordingTransport();
  const dtls = new DtlsContext({ mtu: flight.mtu } as any, SessionType.SERVER);
  await new PackingFlight(new TransportContext(socket), dtls, 4).sendFlight(
    flight,
    times,
  );
  return socket.sent;
};
