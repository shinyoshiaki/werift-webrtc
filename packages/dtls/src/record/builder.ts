import type { DtlsContext } from "../context/dtls";
import type { Handshake } from "../typings/domain";
import { DtlsPlaintext } from "./message/plaintext";

export type Message = { type: number; fragment: Buffer };

export const createFragments =
  (dtls: DtlsContext) => (handshakes: Handshake[]) => {
    dtls.lastFlight = handshakes;

    return handshakes.flatMap((handshake) => {
      handshake.messageSeq = dtls.sequenceNumber++;
      const fragment = handshake.toFragment();
      const fragments = fragment.chunk();
      return fragments;
    });
  };

export const createPlaintext =
  (dtls: DtlsContext) =>
  (fragments: Message[], recordSequenceNumber: number) => {
    return fragments.map((msg) => {
      const plaintext = new DtlsPlaintext(
        {
          contentType: msg.type,
          protocolVersion: dtls.version,
          epoch: dtls.epoch,
          sequenceNumber: recordSequenceNumber,
          contentLen: msg.fragment.length,
        },
        msg.fragment,
      );
      return plaintext;
    });
  };

/** One record of a flight, before its record sequence number is assigned. */
export type FlightRecord = {
  type: number;
  /** Write epoch of the record (0: plaintext, >0: protected). */
  epoch: number;
  /** Plaintext record body. */
  fragment: Buffer;
};

/** The records sent together in one datagram. */
export type FlightDatagram = FlightRecord[];

/**
 * Serialize one flight datagram for a (re)send. Each record gets the next
 * record sequence number of its epoch (RFC 6347 §4.1 / §4.2.4: a
 * retransmitted record carries a new sequence number, so the peer's replay
 * window does not discard it as a duplicate), then `protect` turns it into
 * wire bytes (plaintext for epoch 0, AEAD for later epochs).
 */
export const serializeFlightDatagram = (
  dtls: DtlsContext,
  datagram: FlightDatagram,
  protect: (record: DtlsPlaintext) => Buffer,
) =>
  Buffer.concat(
    datagram.map((record) =>
      protect(
        new DtlsPlaintext(
          {
            contentType: record.type,
            protocolVersion: dtls.version,
            epoch: record.epoch,
            sequenceNumber: dtls.nextRecordSequenceNumber(record.epoch),
            contentLen: record.fragment.length,
          },
          record.fragment,
        ),
      ),
    ),
  );
