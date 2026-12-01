import type { SeededRandom } from "../../../../pbt/src";
import { HandshakeType } from "../../../src/handshake/const";
import { ContentType } from "../../../src/record/const";
import { parsePacket } from "../../../src/record/receive";
import {
  createHandshakeTamper,
  flipByte,
  type PairedTransport,
} from "../../utils";

/**
 * What the path (or a misbehaving sender) changes. `*KeyMismatch`: that side
 * shows the expected certificate but signs with another key. `finishedCiphertextOnce`
 * is the only kind the handshake recovers from (the record fails AEAD and the
 * genuine retransmission completes); every other kind must be refused.
 */
export const TAMPER_KINDS = [
  "serverKeyMismatch",
  "clientKeyMismatch",
  "serverKeyExchange",
  "certificateVerify",
  "serverHelloRandom",
  "serverHelloSessionId",
  "serverCertificate",
  "clientFinishedVerifyData",
  "serverFinishedVerifyData",
  "finishedCiphertextOnce",
] as const;
export type TamperKind = (typeof TAMPER_KINDS)[number];

export type TamperScenario = {
  kind: TamperKind;
  certificate: "rsa" | "ec";
  extendedMasterSecret: boolean;
  certificateRequest: boolean;
  /** Byte position drawn in `[0, 1)`, scaled to the tampered body. */
  position: number;
  /** For `finishedCiphertextOnce`: the direction whose Finished is hit. */
  fromClient: boolean;
};

export const drawTamperScenario = (random: SeededRandom): TamperScenario => {
  const kind = random.pick(TAMPER_KINDS);
  return {
    kind,
    certificate: random.pick(["rsa", "ec"] as const),
    // A different ServerHello makes extended-master-secret keys differ, so
    // the Finished could not be decrypted at all: that kind is drawn without it.
    extendedMasterSecret:
      kind === "serverHelloSessionId" ? false : random.chance(0.6),
    certificateRequest:
      kind === "certificateVerify" || kind === "clientKeyMismatch"
        ? true
        : random.chance(0.6),
    position: random.next(),
    fromClient: random.chance(0.5),
  };
};

const at = (body: Buffer, position: number, from = 0, to = body.length) =>
  from + Math.floor(position * (to - from));

/** Install the tamper of `scenario` on the pair (before connect). */
export const applyTamper = (
  scenario: TamperScenario,
  pair: {
    client: unknown;
    server: unknown;
    clientTransport: PairedTransport;
    serverTransport: PairedTransport;
  },
) => {
  const { kind, position } = scenario;
  const tamperOn = (
    transport: PairedTransport,
    msgType: number,
    pick: (body: Buffer) => number,
  ) => {
    transport.impair = createHandshakeTamper({
      msgType,
      mutate: (body) => flipByte(body, pick(body)),
    });
  };
  switch (kind) {
    case "serverKeyMismatch":
    case "clientKeyMismatch":
      return;
    case "serverKeyExchange":
      return tamperOn(
        pair.serverTransport,
        HandshakeType.server_key_exchange_12,
        (b) => at(b, position),
      );
    case "certificateVerify":
      return tamperOn(
        pair.clientTransport,
        HandshakeType.certificate_verify_15,
        (b) => at(b, position),
      );
    case "serverHelloRandom":
      // server_version(2) || random(32)
      return tamperOn(pair.serverTransport, HandshakeType.server_hello_2, (b) =>
        at(b, position, 2, 34),
      );
    case "serverHelloSessionId":
      // session_id_length(1) at 34, the 1-byte session_id at 35 (not signed)
      return tamperOn(
        pair.serverTransport,
        HandshakeType.server_hello_2,
        () => 35,
      );
    case "serverCertificate":
      return tamperOn(pair.serverTransport, HandshakeType.certificate_11, (b) =>
        at(b, position),
      );
    case "clientFinishedVerifyData":
      return corruptOwnVerifyData(pair.client, position);
    case "serverFinishedVerifyData":
      return corruptOwnVerifyData(pair.server, position);
    case "finishedCiphertextOnce":
      return flipFirstProtectedRecord(
        scenario.fromClient ? pair.clientTransport : pair.serverTransport,
        position,
      );
  }
};

const corruptOwnVerifyData = (peer: unknown, position: number) => {
  const cipher = (peer as { cipher: { verifyData: (b: Buffer) => Buffer } })
    .cipher;
  const verifyData = cipher.verifyData.bind(cipher);
  cipher.verifyData = (buf) => {
    const data = Buffer.from(verifyData(buf));
    return flipByte(data, at(data, position));
  };
};

/** Flip one byte of the first epoch-1 record (the encrypted Finished), once. */
const flipFirstProtectedRecord = (
  transport: PairedTransport,
  position: number,
) => {
  let done = false;
  transport.impair = (data) => {
    if (done) return [data];
    const packets = parsePacket(data);
    const target = packets.find(
      (p) =>
        p.recordLayerHeader.epoch === 1 &&
        p.recordLayerHeader.contentType === ContentType.handshake,
    );
    if (!target) return [data];
    done = true;
    target.fragment = flipByte(target.fragment, at(target.fragment, position));
    return [Buffer.concat(packets.map((p) => p.serialize()))];
  };
};
