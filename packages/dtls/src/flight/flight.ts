import type { DtlsContext } from "../context/dtls";
import type { TransportContext } from "../context/transport";
import { HandshakeType } from "../handshake/const";
import { debug } from "../imports/common";
import {
  createFragments,
  dtls12DatagramSize,
  type FlightDatagram,
  packDatagrams,
  serializeFlightRecords,
} from "../record/builder";
import { ContentType } from "../record/const";
import { FragmentedHandshake } from "../record/message/fragment";
import type { DtlsPlaintext } from "../record/message/plaintext";
import type { Handshake } from "../typings/domain";

const warn = debug("werift-dtls : packages/dtls/src/flight/flight.ts : warn");
const err = debug("werift-dtls : packages/dtls/src/flight/flight.ts : err");

const flightTypes = ["PREPARING", "SENDING", "WAITING", "FINISHED"] as const;

type FlightType = (typeof flightTypes)[number];

export abstract class Flight {
  private transport: TransportContext;
  public dtls: DtlsContext;
  private flight: number;
  private nextFlight?: number | undefined;

  state: FlightType = "PREPARING";
  static RetransmitCount = 10;
  /**
   * When set, transmit aborts after sleep if {@link DtlsContext.hvrGeneration}
   * no longer matches (superseded HVR / Flight3 re-challenge).
   */
  protected transmitGeneration?: number;
  /**
   * Captured {@link DtlsContext.flightTxGeneration} at Flight construction /
   * first transmit. Late transport.send completions after
   * cancelFlightTimers must not log or treat as live association failures.
   */
  private sendGeneration: number;

  constructor(
    transport: TransportContext,
    dtls: DtlsContext,
    flight: number,
    nextFlight?: number,
  ) {
    this.transport = transport;
    this.dtls = dtls;
    this.flight = flight;
    this.nextFlight = nextFlight;
    this.sendGeneration = dtls.flightTxGeneration;
  }

  /**
   * Fragment handshake messages into the records of one datagram, in the
   * current write epoch, and add them to the transcript. Record sequence
   * numbers are assigned when the datagram is (re)sent.
   */
  protected createPacket(handshakes: Handshake[]): FlightDatagram {
    const fragments = createFragments(this.dtls)(handshakes);
    // The transcript holds every handshake message once, as if it were sent
    // as a single fragment (RFC 6347 §4.2.6) — the same form the peer's
    // reassembler produces — not the MTU-sized wire fragments.
    this.dtls.bufferHandshakeCache(
      wholeHandshakeMessages(fragments),
      true,
      this.flight,
    );
    const epoch = this.dtls.epoch;
    return fragments.map((fragment) => ({
      type: ContentType.handshake,
      epoch,
      fragment: fragment.serialize(),
    }));
  }

  /**
   * Wire bytes of one record. Epoch 0 is plaintext; flights that send
   * protected records (Finished) override this with their write cipher.
   */
  protected sealRecord(record: DtlsPlaintext): Buffer {
    if (record.recordLayerHeader.epoch !== 0) {
      throw new Error(
        `flight ${this.flight}: no write cipher for epoch ${record.recordLayerHeader.epoch}`,
      );
    }
    return record.serialize();
  }

  /**
   * True when this Flight instance still owns TX for the association
   * (not closed / not version-committed away / not HVR-superseded).
   */
  private isTransmitStillCurrent(): boolean {
    if (this.dtls.fatalError) return false;
    if (this.dtls.flight === 99) return false;
    if (this.sendGeneration !== this.dtls.flightTxGeneration) return false;
    if (
      this.transmitGeneration !== undefined &&
      this.transmitGeneration !== this.dtls.hvrGeneration
    ) {
      return false;
    }
    return true;
  }

  protected async transmit(buffers: FlightDatagram[]) {
    // Refresh send generation at transmit start so a long-lived Flight that
    // began before a soft timer cancel still tracks the latest association TX gen
    // only when still the active path (fatal/close already bumped gen).
    this.sendGeneration = this.dtls.flightTxGeneration;

    let retransmitCount = 0;
    const closed = this.transport.closedSignal;
    for (; retransmitCount <= Flight.RetransmitCount; retransmitCount++) {
      // The socket closed: nothing is sent or retransmitted any more (the
      // retransmission timer would keep the handshake alive for ~30 s).
      if (closed.aborted) {
        this.setState("FINISHED");
        return;
      }
      // Association may have advanced flight=99 / canceled timers while sleeping.
      if (
        this.nextFlight !== undefined &&
        this.dtls.flight >= this.nextFlight
      ) {
        this.setState("FINISHED");
        break;
      }
      if (this.dtls.fatalError) {
        this.setState("FINISHED");
        throw this.dtls.fatalError;
      }
      if (!this.isTransmitStillCurrent()) {
        this.setState("FINISHED");
        break;
      }

      this.setState("SENDING");
      // Capture generation for this wave so close/fallback mid-send silences
      // late rejections (fire-and-forget must not surface after terminal).
      const waveGen = this.dtls.flightTxGeneration;
      // Association-tagged send: if generation advances before the promise
      // settles, drop the error callback; if already stale, skip TX entirely.
      if (waveGen === this.dtls.flightTxGeneration && !this.dtls.fatalError) {
        this.send(buffers).catch((e) => {
          if (
            waveGen !== this.dtls.flightTxGeneration ||
            this.dtls.flight === 99 ||
            this.dtls.fatalError
          ) {
            // Stale after cancelFlightTimers / hard-close / fatal — ignore.
            return;
          }
          err(this.dtls.sessionId, "fail to send", e);
        });
      }
      this.setState("WAITING");

      if (this.nextFlight === undefined) {
        this.setState("FINISHED");
        break;
      }

      // Cancelable via DtlsContext.cancelFlightTimers (association hard-close).
      // Linear 0.5s, 1s, 1.5s… (existing 1.2 schedule). RFC doubling is
      // computeDtlsRtoMs in DTLS 1.3 flight-tx — aligning 1.2 onto that timer
      // collided dual-stack CH-A retransmit with the cookie ClientHello.
      await this.dtls.flightSleep(1000 * ((retransmitCount + 1) / 2), closed);

      if (closed.aborted) {
        this.setState("FINISHED");
        return;
      }

      if (this.dtls.fatalError) {
        this.setState("FINISHED");
        throw this.dtls.fatalError;
      }

      // Superseded by a newer HVR generation (Flight3 re-challenge) — stop
      // without throwing so only the latest cookie-bearing CH2 is retransmitted.
      if (
        this.transmitGeneration !== undefined &&
        this.transmitGeneration !== this.dtls.hvrGeneration
      ) {
        this.setState("FINISHED");
        break;
      }

      if (this.sendGeneration !== this.dtls.flightTxGeneration) {
        this.setState("FINISHED");
        break;
      }

      if (this.dtls.flight >= this.nextFlight) {
        this.setState("FINISHED");
        break;
      } else {
        warn(
          this.dtls.sessionId,
          "retransmit",
          retransmitCount,
          this.dtls.flight,
        );
      }
    }

    if (this.dtls.fatalError) {
      throw this.dtls.fatalError;
    }

    if (
      this.nextFlight !== undefined &&
      this.dtls.flight < this.nextFlight &&
      retransmitCount > Flight.RetransmitCount
    ) {
      // Do not throw "over retransmit" after association already terminal.
      if (!this.isTransmitStillCurrent()) {
        return;
      }
      err(this.dtls.sessionId, "retransmit failed", retransmitCount);
      throw new Error(
        `over retransmitCount : ${this.flight} ${this.nextFlight}`,
      );
    }
  }

  /**
   * Send records of this flight. Nothing is sent once the flights were
   * stopped (close_notify / fatal alert, or close()), including a flight
   * resent because the peer repeated its own ("flight twice").
   */
  protected send = async (datagrams: FlightDatagram[]) => {
    if (this.transport.closedSignal.aborted) return [];
    // Serialized per (re)send: fresh record sequence numbers each time.
    // The records of the whole flight are packed together into datagrams
    // within the DTLS 1.2 datagram size (`Options.mtu`), so a large flight
    // never needs IP fragmentation and small records share a datagram with
    // their neighbours: the ChangeCipherSpec travels with the Finished, so it
    // cannot be lost alone (the receiver holds a Finished until its
    // ChangeCipherSpec, which would otherwise cost a retransmission round).
    // Test: tests/flight/datagramPacking.test.ts "the ChangeCipherSpec and the Finished of a flight are sent in one datagram (%s)"
    const maxSize = dtls12DatagramSize(this.dtls);
    const records = datagrams.flatMap((datagram) =>
      serializeFlightRecords(this.dtls, datagram, (record) => {
        const header = record.recordLayerHeader;
        if (
          header.contentType === ContentType.handshake &&
          header.epoch === 0 &&
          record.fragment[0] === HandshakeType.client_hello_1
        ) {
          this.dtls.clientHelloRecordSequences.add(header.sequenceNumber);
        }
        return this.sealRecord(record);
      }),
    );
    const wire = packDatagrams(
      keepChangeCipherSpecWithNext(records, maxSize),
      maxSize,
    );
    return Promise.all(wire.map((v) => this.transport.send(v)));
  };

  /**
   * Resend the last flight once because the peer repeated its own flight
   * ("flight twice"). Fire-and-forget like a {@link transmit} wave: a send or
   * seal failure is logged, never left as an unhandled rejection.
   */
  protected resendLastFlight() {
    this.send(this.dtls.lastMessage).catch((e) => {
      if (this.dtls.flight === 99 || this.dtls.fatalError) return;
      err(this.dtls.sessionId, "fail to resend flight", e);
    });
  }

  private setState(state: FlightType) {
    this.state = state;
  }
}

/**
 * Join each ChangeCipherSpec record to the record after it (the Finished)
 * when both fit in one datagram, so {@link packDatagrams} never ends a
 * datagram between them.
 */
const keepChangeCipherSpecWithNext = (records: Buffer[], maxSize: number) => {
  const units: Buffer[] = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    const next = records[i + 1];
    if (
      record[0] === ContentType.changeCipherSpec &&
      next &&
      record.length + next.length <= maxSize
    ) {
      units.push(Buffer.concat([record, next]));
      i++;
    } else {
      units.push(record);
    }
  }
  return units;
};

/**
 * Merge the wire fragments of each handshake message (grouped by
 * `message_seq`, in order) into one message with `fragment_offset` 0 and
 * `fragment_length === length`.
 */
export function wholeHandshakeMessages(
  fragments: FragmentedHandshake[],
): FragmentedHandshake[] {
  const bySeq = new Map<number, FragmentedHandshake[]>();
  for (const fragment of fragments) {
    const parts = bySeq.get(fragment.message_seq) ?? [];
    parts.push(fragment);
    bySeq.set(fragment.message_seq, parts);
  }
  return [...bySeq.values()].map((parts) => {
    const [first] = parts;
    if (
      parts.length === 1 &&
      first.fragment_offset === 0 &&
      first.fragment_length === first.length
    ) {
      return first;
    }
    const body = Buffer.concat(
      [...parts]
        .sort((a, b) => a.fragment_offset - b.fragment_offset)
        .map((p) => p.fragment),
    );
    return new FragmentedHandshake(
      first.msg_type,
      first.length,
      first.message_seq,
      0,
      body.length,
      body,
    );
  });
}
