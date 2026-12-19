// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/** @internal Issues epoch-0 record sequence numbers (RFC 6347 §4.1). */
export interface Epoch0RecordSequenceSource {
  /** Allocates the next number. */
  next(): number;
  /** The number {@link next} would return. */
  peekNext(): number;
}

/**
 * @internal The engine's epoch-0 numbering: its own counter from 0 until
 * another source is injected with {@link use}. Numbers never move back.
 * @see tests/e2e/self12_peer_auth_boundaries.test.ts "a parked DTLS 1.3 engine draws epoch-0 record numbers from the shared counter and cannot move it back"
 */
export class Epoch0RecordSequence implements Epoch0RecordSequenceSource {
  #source: Epoch0RecordSequenceSource = createEpoch0Counter();

  next(): number {
    return this.#source.next();
  }

  peekNext(): number {
    return this.#source.peekNext();
  }

  /** @throws when `source` would issue a number this engine already used. */
  use(source: Epoch0RecordSequenceSource): void {
    if (source.peekNext() < this.peekNext()) {
      throw new Error(
        `epoch-0 record sequence cannot move back (${source.peekNext()} < ${this.peekNext()})`,
      );
    }
    this.#source = source;
  }
}

const createEpoch0Counter = (): Epoch0RecordSequenceSource => {
  let nextSeq = 0;
  return { next: () => nextSeq++, peekNext: () => nextSeq };
};
