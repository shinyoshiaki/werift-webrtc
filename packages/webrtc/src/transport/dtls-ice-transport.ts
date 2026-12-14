import type { Connection } from "../../../ice/src";
import {
  allowsAuthenticatedDtlsDelivery,
  connectionDatagramEvent,
} from "../../../ice/src/internal/datagram";
import type { Address, DatagramRxMeta, Transport } from "../imports/common";
import type { IceConnection } from "../imports/ice";
import { isDtls } from "../utils";

/**
 * The DTLS socket's view of the ICE connection. The ICE connection belongs to
 * {@link RTCIceTransport} (shared with SRTP, stopped by
 * {@link RTCDtlsTransport.stop}): when the DTLS socket closes its transport
 * (after a received close_notify or fatal alert, or close()), this only
 * detaches DTLS from ICE; it never closes the ICE agent.
 */
class IceTransport implements Transport {
  closed: boolean = false;
  private readonly datagramSubscription: { unSubscribe(): void };
  /**
   * ICE selected-pair path is already authenticated — DTLS 1.2 must not treat
   * AEAD-protected alerts as "pre-auth" merely because UDP pin is unavailable.
   */
  readonly peerAuthenticated = true;
  private ice: IceConnection;
  /**
   * Whether DTLS from the retained previous selected pair (RFC 8445 §9) is
   * this association's. The first association's always is. A new
   * association (RFC 8842 section 3.1 handover) starts with `false`: the
   * retained pair is then the replaced association's path. It becomes
   * `true` once this carrier delivers DTLS on an authenticated
   * current-generation pair: ICE forgets the retained pairs at that point,
   * so the pair a later ICE restart retains is this association's own.
   * @see tests/issue/927.test.ts
   */
  private acceptPreviousSelectedPair: boolean;
  constructor(
    ice: IceConnection,
    { acceptPreviousSelectedPair }: { acceptPreviousSelectedPair: boolean },
  ) {
    this.ice = ice;
    this.acceptPreviousSelectedPair = acceptPreviousSelectedPair;
    this.datagramSubscription = connectionDatagramEvent(ice).subscribe(
      (ctx) => {
        // RFC 8445 §9: after an ICE restart the peer keeps sending on the
        // previously selected pair until a new pair is selected. This
        // transport carries the non-SPED association, which is the same
        // DTLS association on both paths, so accept DTLS from that retained
        // (previously authenticated) pair as well; dropping it stalls a
        // handshake that straddles the restart. The SPED carrier does not
        // use this transport and keeps the strict current-generation rule.
        // A new association (RFC 8842 section 3.1 handover) does not until
        // it has used a pair of its own: before that the previous pair
        // belongs to the peer of the replaced association, whose records
        // (its close_notify) must not reach the new one. After that a
        // restart of the new association retains its own pair, which is
        // accepted as for the first association.
        if (!isDtls(ctx.bytes)) return;
        const current = allowsAuthenticatedDtlsDelivery(
          ctx,
          (ice as Connection).generation,
        );
        if (current) this.acceptPreviousSelectedPair = true;
        if (
          current ||
          (this.acceptPreviousSelectedPair &&
            ctx.fromPreviousSelectedPair === true)
        ) {
          if (this.onData) {
            // 世代トークンを engine RX queue まで運び、restart 後の stale 実行を防ぐ。
            this.onData(ctx.bytes, ctx.source, {
              rxGeneration: ctx.generation,
            });
          }
        }
      },
    );
  }
  onData: (buf: Buffer, addr?: Address, meta?: DatagramRxMeta) => void =
    () => {};

  /**
   * DTLS 1.3 cookie HRR / anti-amp keys the peer from the RX 5-tuple.
   * ICE already demuxed to the nominated pair, so expose that remote address
   * instead of an empty AddressInfo (which made cookie HRR undeliverable).
   */
  get address() {
    const [address, port] = this.remotePeer();
    return { address, port, family: address.includes(":") ? "IPv6" : "IPv4" };
  }

  get rinfo() {
    const [address, port] = this.remotePeer();
    return { address, port };
  }

  /**
   * The DTLS association may record a datagram source here (as on a UDP
   * transport). ICE routes every send over the nominated pair, so the value
   * is not used: ignore it instead of throwing on the read-only accessor.
   */
  set rinfo(_rinfo: { address?: string; port?: number } | undefined) {}

  type: string = "ice";

  readonly send = (data: Buffer, _addr?: Address) => {
    if (this.closed) return Promise.resolve();
    if (this.retired) return this.pinned?.(data) ?? Promise.resolve();
    return this.ice.send(data);
  };

  private pinned?: (data: Buffer) => Promise<void>;
  private retired = false;

  /**
   * RFC 8842 section 3.1 handover: remember the selected pair now, before the
   * remote ICE generation changes (which clears the selection). Changes
   * nothing else, so a description that does not commit leaves the
   * association as it was.
   */
  pin() {
    if (!this.retired) this.pinned = pinnedPairSender(this.ice) ?? this.pinned;
  }

  /**
   * The association on this carrier is being replaced: nothing is received
   * any more, and the records it still sends (SCTP ABORT, close_notify) go
   * over the pinned pair, so they reach its own peer and never the new one.
   */
  retire() {
    if (this.closed || this.retired) return;
    this.pinned ??= pinnedPairSender(this.ice);
    this.retired = true;
    this.datagramSubscription.unSubscribe();
  }

  /** Detach DTLS from ICE: no more DTLS records in either direction. */
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.datagramSubscription.unSubscribe();
  }

  private remotePeer(): Address {
    const nominated = this.ice.nominated;
    if (nominated) {
      return nominated.remoteAddr;
    }
    return ["0.0.0.0", 0];
  }
}

/**
 * @internal A sender bound to the pair selected now (none when nothing is selected):
 * it keeps sending there after an ICE restart cleared the selection.
 */
export function pinnedPairSender(
  ice: IceConnection,
): ((data: Buffer) => Promise<void>) | undefined {
  const pair = (ice as Connection).nominated;
  if (!pair) return undefined;
  return async (data) => {
    await pair.protocol.sendData(data, pair.remoteAddr);
  };
}

/** @internal DTLS socket carrier over the nominated ICE pair. */
export const createIceTransport = (
  ice: IceConnection,
  options: { acceptPreviousSelectedPair: boolean } = {
    acceptPreviousSelectedPair: true,
  },
) => new IceTransport(ice, options);
