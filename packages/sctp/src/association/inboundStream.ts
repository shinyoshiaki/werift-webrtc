// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

import type { DataChunk } from "../chunk";
import {
  uint16Add,
  uint16Gt,
  uint32Gt,
  uint32Gte,
} from "../imports/commonSansIo";
import {
  SCTP_DATA_FIRST_FRAG,
  SCTP_DATA_LAST_FRAG,
  SCTP_DATA_UNORDERED,
} from "./dataFlags";
import { tsnPlusOne } from "./tsn";
// Classes that are only types here; scriptc compiles them only when loaded.
import "../chunk";

/** A message out of a stream: stream ID, PPID and payload. */
export type StreamMessage = [number, number, Buffer];

/**
 * The payload of a received single-fragment message as a Buffer of its own:
 * a copy that shares no memory with the received packet. Several DATA chunks
 * of one packet are views of the same ArrayBuffer; handing such a view to the
 * application would let it overwrite or transfer (detach) the payload of the
 * other messages of the packet, after their TSNs were acknowledged. Small
 * copies come from Node's Buffer pool, whose ArrayBuffer cannot be
 * transferred; larger ones get their own.
 * Test: tests/receiveOwnership.test.ts "受信したメッセージの ArrayBuffer を転送（detach）しても、同じパケットのほかのメッセージは $mode で届く"
 */
export function ownedPayload(payload: Buffer): Buffer {
  return Buffer.from(payload);
}

export class InboundStream {
  reassembly: DataChunk[] = [];
  streamSequenceNumber = 0; // SSN

  constructor() {}

  addChunk(chunk: DataChunk) {
    if (
      this.reassembly.length === 0 ||
      uint32Gt(chunk.tsn, this.reassembly[this.reassembly.length - 1].tsn)
    ) {
      this.reassembly.push(chunk);
      return;
    }

    for (let i = 0; i < this.reassembly.length; i++) {
      const v = this.reassembly[i];
      if (v.tsn === chunk.tsn) throw new Error("duplicate chunk in reassembly");

      if (uint32Gt(v.tsn, chunk.tsn)) {
        this.reassembly.splice(i, 0, chunk);
        break;
      }
    }
  }

  /** Takes out every message that can be delivered now. */
  popMessages(): StreamMessage[] {
    const messages: StreamMessage[] = [];
    let message = this.popMessage();
    while (message) {
      messages.push(message);
      message = this.popMessage();
    }
    return messages;
  }

  /** Takes out the next message that can be delivered now. */
  popMessage(): StreamMessage | undefined {
    let pos = 0;
    let startPos = -1;
    let expectedTsn = 0;
    let ordered = false;
    while (pos < this.reassembly.length) {
      const chunk = this.reassembly[pos];
      if (startPos < 0) {
        ordered = !(chunk.flags & SCTP_DATA_UNORDERED);
        if (!(chunk.flags & SCTP_DATA_FIRST_FRAG)) {
          if (ordered) {
            break;
          } else {
            pos++;
            continue;
          }
        }
        if (
          ordered &&
          uint16Gt(chunk.streamSeqNum, this.streamSequenceNumber)
        ) {
          break;
        }
        expectedTsn = chunk.tsn;
        startPos = pos;
      } else if (chunk.tsn !== expectedTsn) {
        if (ordered) {
          break;
        } else {
          // The partial message is broken; this chunk may start the next one.
          startPos = -1;
          continue;
        }
      }

      if (chunk.flags & SCTP_DATA_LAST_FRAG) {
        const end = pos + 1;
        let userData: Buffer;
        if (end - startPos === 1) {
          // Single-fragment message: a copy, as Buffer.concat made before. The
          // received slice shares its ArrayBuffer with the whole packet (the
          // DATA chunks of other messages, still to be delivered or
          // reassembled), and the application owns what it receives: it may
          // transfer (detach) its ArrayBuffer, e.g. postMessage(msg, [msg.buffer]).
          userData = ownedPayload(chunk.userData);
        } else {
          const parts: Buffer[] = [];
          for (let i = startPos; i < end; i++) {
            parts.push(this.reassembly[i].userData);
          }
          userData = Buffer.concat(parts);
        }

        this.reassembly.splice(startPos, end - startPos);
        if (ordered && chunk.streamSeqNum === this.streamSequenceNumber) {
          this.streamSequenceNumber = uint16Add(this.streamSequenceNumber, 1);
        }
        return [chunk.streamId, chunk.protocol, userData];
      }
      pos++;
      expectedTsn = tsnPlusOne(expectedTsn);
    }
    return undefined;
  }

  /**
   * Applies a FORWARD-TSN entry (RFC 3758 3.6): ordered messages with SSN up to
   * `ssn` are no longer waited for. Complete ones are returned for delivery in
   * order, incomplete ones are dropped, and the expected SSN moves past `ssn`
   * (never backwards, so a stale/duplicated entry is harmless).
   */
  forwardSequenceNumber(ssn: number) {
    const messages: StreamMessage[] = [];
    let prunedSize = 0;
    let fragments: DataChunk[] = [];
    const dropFragments = () => {
      for (const c of fragments) prunedSize += c.userData.length;
      fragments = [];
    };

    this.reassembly = this.reassembly.filter((chunk) => {
      if (
        chunk.flags & SCTP_DATA_UNORDERED ||
        uint16Gt(chunk.streamSeqNum, ssn)
      ) {
        return true;
      }
      const prev = fragments[fragments.length - 1];
      if (chunk.flags & SCTP_DATA_FIRST_FRAG) {
        dropFragments();
      } else if (
        !prev ||
        chunk.tsn !== tsnPlusOne(prev.tsn) ||
        chunk.streamSeqNum !== prev.streamSeqNum
      ) {
        dropFragments();
        prunedSize += chunk.userData.length;
        return false;
      }
      fragments.push(chunk);
      if (chunk.flags & SCTP_DATA_LAST_FRAG) {
        messages.push([
          chunk.streamId,
          chunk.protocol,
          Buffer.concat(fragments.map((c) => c.userData)),
        ]);
        fragments = [];
      }
      return false;
    });
    dropFragments();

    const nextSsn = uint16Add(ssn, 1);
    if (uint16Gt(nextSsn, this.streamSequenceNumber)) {
      this.streamSequenceNumber = nextSsn;
    }
    return { messages, prunedSize };
  }

  /** Removes unordered chunks with TSN up to `tsn`. */
  pruneUnorderedChunks(tsn: number) {
    let size = 0;
    this.reassembly = this.reassembly.filter((chunk) => {
      if (chunk.flags & SCTP_DATA_UNORDERED && uint32Gte(tsn, chunk.tsn)) {
        size += chunk.userData.length;
        return false;
      }
      return true;
    });
    return size;
  }

  pruneChunks(tsn: number) {
    // """
    // Prune chunks up to the given TSN.
    // """

    let pos = -1,
      size = 0;

    for (let i = 0; i < this.reassembly.length; i++) {
      const chunk = this.reassembly[i];
      if (uint32Gte(tsn, chunk.tsn)) {
        pos = i;
        size += chunk.userData.length;
      } else {
        break;
      }
    }

    this.reassembly = this.reassembly.slice(pos + 1);
    return size;
  }
}
