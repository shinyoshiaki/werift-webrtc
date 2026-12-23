import type { RTCDtlsTransport } from "../../transport/dtls";
import type { RTCRtpReceiver } from "../rtpReceiver";

/** An `a=extmap` ID and the URI it names. */
export type HeaderExtensionId = { readonly id: number; readonly uri: string };

type IdMap = { readonly [id: number]: string };
type Entry = {
  readonly uriOf: IdMap;
  /** `uriOf` as a list, delivered with packets: a new one per change. */
  readonly list: readonly HeaderExtensionId[];
  /**
   * ID → the registration that named it last (a later one is higher). An ID
   * a later description dropped keeps its old number.
   */
  readonly revisionOf: { readonly [id: number]: number };
};
type HeaderExtensionLookup = Pick<Entry, "uriOf" | "list">;

const lookupOf = (uriOf: IdMap): HeaderExtensionLookup => ({
  uriOf,
  list: Object.entries(uriOf).map(([id, uri]) => ({ id: Number(id), uri })),
});

/**
 * Header extension ID → URI per m-line (receiver). An ID names one URI within
 * a BUNDLE group only (RFC 8285 section 5, RFC 9143 section 9.1): m-lines on
 * separate transports may give one ID to different URIs.
 *
 * A packet is read with the IDs of the m-line its SSRC routes to. An ID that
 * m-line does not have, and a packet whose m-line is not known yet (it is
 * found by the MID / RID the packet carries), are read with the IDs of every
 * m-line on the packet's transport.
 */
export class HeaderExtensionTable {
  private entries = new Map<RTCRtpReceiver, Entry>();
  private revision = 0;
  /**
   * The lookup over a whole transport since the last change, with the
   * transports the m-lines had: moving one to another transport ends it.
   */
  private readonly merged = new Map<
    RTCDtlsTransport | undefined,
    { transports: readonly RTCDtlsTransport[]; lookup: HeaderExtensionLookup }
  >();

  /** IDs the m-line had before stay, unless `extensions` gives them a URI. */
  register(receiver: RTCRtpReceiver, extensions: readonly HeaderExtensionId[]) {
    const previous = this.entries.get(receiver);
    const uriOf: { [id: number]: string } = { ...previous?.uriOf };
    const revisionOf: { [id: number]: number } = { ...previous?.revisionOf };
    this.revision++;
    for (const { id, uri } of extensions) {
      uriOf[id] = uri;
      revisionOf[id] = this.revision;
    }
    this.entries.set(receiver, { ...lookupOf(uriOf), revisionOf });
    this.merged.clear();
  }

  delete(receiver: RTCRtpReceiver) {
    this.entries.delete(receiver);
    this.merged.clear();
  }

  snapshot(): ReadonlyMap<RTCRtpReceiver, Entry> {
    return new Map(this.entries);
  }

  restore(snapshot: ReadonlyMap<RTCRtpReceiver, Entry>) {
    this.entries = new Map(snapshot);
    this.merged.clear();
  }

  /**
   * How to read the header extensions `elements` of a packet of `receiver`
   * (undefined: not known yet) on `transport` (undefined: any).
   */
  lookup(
    receiver: RTCRtpReceiver | undefined,
    transport: RTCDtlsTransport | undefined,
    elements: readonly { readonly id: number }[],
  ): HeaderExtensionLookup {
    const own = receiver && this.entries.get(receiver);
    if (own && elements.every(({ id }) => own.uriOf[id] !== undefined)) {
      return own;
    }
    return this.lookupOnTransport(transport);
  }

  /** M-lines held, for the leak probe. */
  get size() {
    return this.entries.size;
  }

  private lookupOnTransport(
    transport: RTCDtlsTransport | undefined,
  ): HeaderExtensionLookup {
    const receivers = [...this.entries.keys()];
    const known = this.merged.get(transport);
    if (known?.transports.every((t, i) => t === receivers[i]!.dtlsTransport)) {
      return known.lookup;
    }
    // An m-line keeps IDs it dropped, and another one of its BUNDLE group may
    // have given them to other URIs since: per ID, the latest one wins.
    // Test: tests/media/headerExtensionForwarding.test.ts "BUNDLE の m-line が使わなくなった ID を別の m-line が別の URI に使うと、対応にない要素を含むパケットも新しい URI で読む"
    const uriOf: { [id: number]: string } = {};
    const revisionOf: { [id: number]: number } = {};
    for (const [receiver, entry] of this.entries) {
      if (transport && receiver.dtlsTransport !== transport) continue;
      for (const { id, uri } of entry.list) {
        const revision = entry.revisionOf[id]!;
        if (revision < (revisionOf[id] ?? 0)) continue;
        uriOf[id] = uri;
        revisionOf[id] = revision;
      }
    }
    const lookup = lookupOf(uriOf);
    this.merged.set(transport, {
      transports: receivers.map((r) => r.dtlsTransport),
      lookup,
    });
    return lookup;
  }
}
