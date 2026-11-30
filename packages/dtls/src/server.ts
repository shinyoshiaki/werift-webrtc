import {
  CLIENT_SENT_NO_CERTIFICATE,
  HandshakeVerificationError,
} from "./cipher/signature12";
import { SessionType } from "./cipher/suites/abstract";
import { DTLS12_MAX_RECORD_SEQUENCE } from "./context/dtls";
import { Dtls13Connection } from "./engine/v1_3/connection";
import { commitClientHelloToAssociation } from "./flight/server/commitClientHello";
import { flight2 } from "./flight/server/flight2";
import { Flight4 } from "./flight/server/flight4";
import { Flight6 } from "./flight/server/flight6";
import { HandshakeType } from "./handshake/const";
import {
  peerKeyFromAddr,
  verifyDtls12HelloVerifyCookie,
} from "./handshake/extensions/cookie";
import { SupportedVersions } from "./handshake/extensions/supportedVersions";
import { ClientHello } from "./handshake/message/client/hello";
import { isStandardHandshakeValidation } from "./handshake/validation";
import type { Address, DatagramRxMeta } from "./imports/common";
import { debug } from "./imports/common";
import { AlertDesc, ContentType } from "./record/const";
import type { FragmentedHandshake } from "./record/message/fragment";
import { serializePlaintextRecord } from "./record/v1_3/record";
import type { DtlsInternalOptions } from "./socket";
import { DtlsSocket, type Options } from "./socket";
import {
  DtlsVersion,
  ProtocolVersionError,
  peerVersionsFromSupportedVersionsWire,
  selectVersion,
  supportsVersion,
} from "./version";

const log = debug("werift-dtls : packages/dtls/src/server.ts : log");

/**
 * Capture ClientHello source from UdpTransport.rinfo (set on last datagram)
 * so dual-engine reinject preserves peer for cookie address validation.
 */
function peerAddrFromTransport(transport: {
  rinfo?: { address?: string; port?: number };
}): [string, number] | { address?: string; port?: number } | undefined {
  const r = transport.rinfo;
  if (r?.address != null && r?.port != null) {
    return [r.address, r.port];
  }
  return r;
}

export class DtlsServer extends DtlsSocket {
  /** Public constructor — accepts stable {@link Options} only. */
  constructor(options: Options) {
    super(options, SessionType.SERVER);
    this.onHandleHandshakes = this.handleHandshakes;

    const versions = this.protocolVersions;
    const only13 = versions.length === 1 && versions[0] === DtlsVersion.V1_3;
    const dual =
      supportsVersion(versions, DtlsVersion.V1_3) &&
      supportsVersion(versions, DtlsVersion.V1_2);
    // Pure DTLS 1.3 server: engine owns the transport from the start.
    // Dual [1.3,1.2] (only dual order after normalize) starts on 1.2 association path and
    // dispatches to 1.3 only after selectVersion chooses V1_3.
    if (only13) {
      this.startEngine13();
    } else if (dual) {
      // Before version selection there is no 1.3 engine to own carrier.inject.
      // Route the embedded ClientHello through the association dispatcher;
      // selecting 1.3 will create the engine and rebind this same carrier.
      const carrier = (this.options as DtlsInternalOptions).handshakeCarrier;
      carrier?.setInjectHandler((bytes, peer, opts) =>
        this.serverAssociationInject(bytes, peer, opts),
      );
    }

    log(this.dtls.sessionId, "start server", {
      versions,
      only13,
      dual,
      prefer13: versions[0] === DtlsVersion.V1_3,
    });
  }

  private startEngine13() {
    if (!this.options.cert || !this.options.key) {
      throw new Error("DTLS 1.3 requires cert and key options");
    }
    this.invalidateLegacy12HandshakeOwnership();
    const engine = new Dtls13Connection(
      {
        transport: this.options.transport,
        cert: this.options.cert,
        key: this.options.key,
        srtpProfiles: this.options.srtpProfiles,
        certificateRequest: this.options.certificateRequest,
        addressValidation: this.options.addressValidation,
        peerIdentityMode: this.peerIdentityMode,
        groups: this.options.namedGroups
          ? [...this.options.namedGroups]
          : undefined,
        mtu: this.options.mtu,
        maxEarlyAppDataRecords: this.options.maxEarlyAppDataRecords,
        maxEarlyAppDataBytes: this.options.maxEarlyAppDataBytes,
        // handshakeCarrier is DtlsInternalOptions only (not stable Public API)
        carrier: (this.options as DtlsInternalOptions).handshakeCarrier,
        // Engine only speaks 1.3 once selected; preference used at association
        offeredProtocolVersions: [DtlsVersion.V1_3],
      },
      SessionType.SERVER,
    );
    this.bridgeEngine13(engine);
    // Association owns UDP + carrier.inject for pure/dual 1.3 server so
    // engine constructor cannot keep exclusive RX (phase/peer gate parity
    // with dual client association dispatcher).
    this.bindServerEngine13Inbound(engine);
  }

  /**
   * Point transport.onData and carrier.inject at the association dispatcher.
   * Engine still processes 1.3 records via injectDatagram; association drops
   * RX when torn down and never lets engine steal ownership after commit.
   */
  private bindServerEngine13Inbound(engine: Dtls13Connection): void {
    this.transport.socket.onData = this.udpOnMessage;
    const carrier = engine.getHandshakeCarrier();
    if (carrier && !carrier.isClosed()) {
      carrier.setInjectHandler((bytes, peer, opts) =>
        this.serverAssociationInject(bytes, peer, opts),
      );
    }
  }

  /**
   * carrier.inject entry for server 1.3: same terminal/peer path as UDP.
   * Does not mutate transport.rinfo before engine peer gate.
   */
  private serverAssociationInject(
    bytes: Buffer,
    peer?: [string, number] | { address?: string; port?: number } | string,
    opts?: { rxGeneration?: number },
  ): void | Promise<void> {
    if (this.associationTornDown) return;
    if (this.engine13?.getHandshakeCarrier()?.isStaleInboundInject?.()) {
      return;
    }
    let addr: Address | undefined;
    if (peer != null) {
      if (Array.isArray(peer)) {
        addr = [peer[0], peer[1]];
      } else if (typeof peer === "string") {
        const i = peer.lastIndexOf(":");
        if (i > 0) {
          addr = [peer.slice(0, i), Number(peer.slice(i + 1))];
        }
      } else if (peer.address != null && peer.port != null) {
        addr = [peer.address, peer.port];
      }
    }
    return this.udpOnMessage(Buffer.from(bytes), addr, opts);
  }

  /**
   * Association RX: 1.3 engine when active, else DTLS 1.2 record path.
   * Terminal association drops all inbound (UDP and inject).
   */
  protected udpOnMessage = (
    data: Buffer,
    addr?: Address,
    meta?: DatagramRxMeta,
  ) => {
    if (this.associationTornDown) return;
    const eng = this.engine13;
    if (eng && !eng.isClosed()) {
      const peer = addr ? ([addr[0], addr[1]] as [string, number]) : undefined;
      return eng.injectDatagram(data, peer, meta?.rxGeneration);
    }
    this.handleUdpDatagram(data, addr, meta);
  };

  /**
   * Association-layer version selection from ClientHello supported_versions
   * and local protocolVersions preference order.
   */
  private selectVersionFromClientHello(
    clientHello: ClientHello,
  ): DtlsVersion | undefined {
    const ext = clientHello.extensions.find(
      (e) => e.type === SupportedVersions.type,
    );
    let peerSupported: DtlsVersion[];
    if (!ext) {
      // Extension absent only → legacy DTLS 1.2
      peerSupported = peerVersionsFromSupportedVersionsWire(undefined);
    } else {
      try {
        const sv = SupportedVersions.fromData(ext.data, false);
        // Empty / unknown-only → [] → no overlap (protocol_version), not 1.2
        peerSupported = peerVersionsFromSupportedVersionsWire(sv.versions);
      } catch {
        // Malformed supported_versions (odd length, trailing bytes, empty list)
        return this.lenientDtls12Fallback();
      }
    }
    try {
      // A well-formed list without an overlap always fails: the peer cannot
      // negotiate a version it did not list (RFC 8446 §4.2.1).
      return selectVersion(this.protocolVersions, peerSupported);
    } catch {
      return undefined;
    }
  }

  /**
   * `handshakeValidation: "lenient"`: a malformed supported_versions is
   * ignored, as before the strict checks, so DTLS 1.2 is negotiated when this
   * side offers it. `"standard"` answers it with a protocol_version alert.
   */
  private lenientDtls12Fallback(): DtlsVersion | undefined {
    if (isStandardHandshakeValidation(this.options.handshakeValidation)) {
      return undefined;
    }
    return this.protocolVersions.includes(DtlsVersion.V1_2)
      ? DtlsVersion.V1_2
      : undefined;
  }

  private flight6?: Flight6;

  /** renegotiation(): the old Flight6 belongs to the replaced DtlsContext. @internal */
  protected resetLegacy12RoleHandshake(): void {
    this.flight6 = undefined;
  }

  /**
   * Peer binding of a DTLS 1.2 HelloVerifyRequest cookie. With an
   * authenticated single-peer transport (WebRTC over ICE) the transport path
   * is the peer and its reported address can change between the two
   * ClientHellos (the nominated pair moves), so the cookie is not bound to
   * an address there; otherwise it is bound to the ClientHello source.
   */
  private cookiePeerKey(addr?: Address) {
    return this.peerIdentityMode === "authenticated-single-peer"
      ? "authenticated-single-peer"
      : peerKeyFromAddr(addr);
  }

  private handleHandshakes = async (
    assembled: FragmentedHandshake[],
    peer?: Address,
    meta?: DatagramRxMeta,
    recordSequence?: number,
  ) => {
    if (this.engine13) return;
    const rxGeneration = meta?.rxGeneration;
    // Ownership of the handshake this datagram started in: renegotiation()
    // keeps the RX generation but replaces the DtlsContext.
    const ownsHandshake = this.captureLegacy12Handshake();
    const isActive = () =>
      ownsHandshake() &&
      !this.associationTornDown &&
      !this.engine13 &&
      this.isCurrentRxGeneration(rxGeneration);
    if (!isActive()) return;

    // Freeze the datagram source for this async turn. Concurrent spoof RX may
    // overwrite UdpTransport.rinfo before Flight2 / protocol alerts send.
    const replyTo: Address | undefined =
      peer ??
      (() => {
        const p = peerAddrFromTransport(
          this.options.transport as {
            rinfo?: { address?: string; port?: number };
          },
        );
        if (Array.isArray(p)) return [p[0], p[1]] as Address;
        if (p && p.address != null && p.port != null) {
          return [p.address, p.port] as Address;
        }
        return undefined;
      })();

    log(
      this.dtls.sessionId,
      "handleHandshakes",
      assembled.map((a) => a.msg_type),
    );

    for (const handshake of assembled) {
      if (!isActive() || this.handshakeStopped) return;
      switch (handshake.msg_type) {
        // flight1,3
        case HandshakeType.client_hello_1:
          {
            // Wire-initiated renegotiation is not supported after connect.
            // Unauthenticated epoch-0 ClientHello is already dropped in
            // handleUdpDatagram; defense in depth if an authenticated path ever
            // delivers a late CH.
            if (this.connected || this.associationTornDown) {
              log(
                this.dtls.sessionId,
                "ignore ClientHello after connected (no wire renegotiation)",
              );
              return;
            }
            const clientHello = ClientHello.deSerialize(handshake.fragment);

            // Association-layer version negotiation for every 1.2-path
            // ClientHello (1.2-only and dual). RFC 8446 / 9147: when
            // supported_versions is present, that list is the only input —
            // never infer 1.3-only from cipher suites (e.g. 0x1301+0x1302).
            // Extension absent → legacy DTLS 1.2.
            const selected = this.selectVersionFromClientHello(clientHello);
            if (selected === DtlsVersion.V1_3) {
              if (!isActive()) return;
              // Preserve ClientHello source for dtls-cookie peerKey mint/verify.
              const peerAddr: [string, number] | undefined = replyTo
                ? [replyTo[0], replyTo[1]]
                : undefined;
              this.startEngine13();
              const eng = this.engine13 as Dtls13Connection | undefined;
              if (eng) {
                if (!this.isCurrentRxGeneration(rxGeneration)) return;
                const fragBytes = handshake.serialize();
                const pkt = serializePlaintextRecord(
                  ContentType.handshake,
                  0,
                  0,
                  fragBytes,
                );
                eng.injectDatagram(pkt, peerAddr, meta?.rxGeneration);
              }
              log("association selected DTLS 1.3, reinjected ClientHello", {
                peer: peerAddr,
                preference: this.protocolVersions,
              });
              return;
            }
            if (selected === undefined) {
              // No overlap (incl. 1.2-only × 1.3-only). Association-fatal
              // only when the peer is authenticated (UDP pin after cookie,
              // or ICE / authenticated-single-peer). Pre-auth UDP must not
              // DoS the listening server.
              await this.sendPlaintextAlert(
                AlertDesc.ProtocolVersion,
                replyTo,
                this.dtls.clientHelloCommitted ? undefined : recordSequence,
              );
              if (!isActive()) return;
              if (this.hasAssociationPeerAuth()) {
                this.reportLegacy12Fatal(
                  new ProtocolVersionError(
                    "no overlapping DTLS protocol version with peer",
                  ),
                );
              }
              return;
            }
            // selected === V1_2 → DTLS 1.2 path (flight2/4). Dual-capable
            // servers include the DOWNGRD sentinel in ServerHello.
            log("association selected DTLS 1.2 (local preference order)", {
              preference: this.protocolVersions,
            });

            if (clientHello.cookie.length === 0) {
              // Late cookie-less CH after commit must not re-enter flight2 / HVR.
              if (this.dtls.clientHelloCommitted || this.dtls.flight >= 4) {
                log(
                  this.dtls.sessionId,
                  "ignore cookie-less ClientHello after association commit",
                );
                return;
              }
              // Pre-cookie: HVR only — no association cipher/srtp commit.
              log(this.dtls.sessionId, "send flight2 (HelloVerifyRequest)");
              flight2(this.transport, this.dtls)(
                clientHello,
                replyTo,
                handshake.message_seq,
                this.cookiePeerKey(replyTo),
                recordSequence,
              );
            } else {
              // Cookie must bind source address + ClientHello parameters
              // (RFC 6347 HMAC style / RFC 9147 address dependency).
              const peerKey = this.cookiePeerKey(replyTo);
              const chBody = clientHello.serialize();
              const cookieOk = verifyDtls12HelloVerifyCookie(
                this.dtls.cookieSecret,
                clientHello.cookie,
                peerKey,
                chBody,
              );
              if (!cookieOk) {
                // Already committed: do not re-challenge (would confuse client
                // mid-Flight4). Drop invalid late CH2.
                if (this.dtls.clientHelloCommitted || this.dtls.flight >= 4) {
                  log(
                    this.dtls.sessionId,
                    "ignore invalid cookie CH2 after association commit",
                    { peerKey },
                  );
                  return;
                }
                log(this.dtls.sessionId, "invalid DTLS 1.2 cookie — re-HVR", {
                  peerKey,
                  cookieLen: clientHello.cookie.length,
                });
                // Do not pin, do not Flight4, do not commit crypto state.
                // Re-challenge: mint fresh HVR for this source (RFC 6347).
                const ch1Shape = ClientHello.deSerialize(chBody);
                ch1Shape.cookie = Buffer.alloc(0);
                flight2(this.transport, this.dtls)(
                  ch1Shape,
                  replyTo,
                  handshake.message_seq,
                  peerKey,
                  recordSequence,
                );
                return;
              }

              // Duplicate / retransmitted CH2 after first commit: resend cached
              // Flight4 only — never regenerate serverRandom / ECDHE.
              if (this.dtls.clientHelloCommitted || this.dtls.flight >= 4) {
                log(
                  this.dtls.sessionId,
                  "duplicate cookie CH2 — Flight4 resend without re-commit",
                );
                await new Flight4(
                  this.transport,
                  this.dtls,
                  this.cipher,
                  this.srtp,
                ).exec(handshake, clientHello, this.options.certificateRequest);
                if (!isActive()) return;
                return;
              }

              // First cookie-validated CH2: commit CH params then pin and amplify.
              try {
                commitClientHelloToAssociation(
                  clientHello,
                  this.dtls,
                  this.cipher,
                  this.srtp,
                );
              } catch (e) {
                log(
                  this.dtls.sessionId,
                  "commit ClientHello after cookie failed",
                  e,
                );
                // UDP without pin: keep listening (do not DoS the server).
                // Authenticated-single-peer (ICE): handshake failed with the
                // only peer — association-fatal.
                // RFC 5246 §7.2.2: no acceptable set of parameters is a
                // handshake_failure alert, not a silent teardown.
                // Test: tests/e2e/self12_peer_auth_signature.test.ts "a cookie-validated ClientHello without a common parameter fails with handshake_failure on an authenticated path"
                if (this.hasAssociationPeerAuth()) {
                  this.failLegacy12HandshakeVerification(
                    new HandshakeVerificationError(
                      AlertDesc.HandshakeFailure,
                      `ClientHello negotiation failed: ${e instanceof Error ? e.message : String(e)}`,
                    ),
                  );
                }
                return;
              }
              this.dtls.clientHelloCommitted = true;
              this.dtls.cookie = Buffer.from(clientHello.cookie);
              // The HelloVerifyRequests echoed this client's record numbers
              // (flight2, stateless): continue above the cookie-validated
              // ClientHello's, so no record of this side repeats one of them,
              // as OpenSSL's DTLSv1_listen() does. Only a number that leaves
              // the 48-bit space room is taken (it comes from the peer).
              // Test: tests/e2e/self12_hvr_rechallenge.test.ts "a pre-cookie ClientHello with the largest record number does not move the server's counters"
              if (
                recordSequence !== undefined &&
                recordSequence < DTLS12_MAX_RECORD_SEQUENCE - 2 ** 32
              ) {
                this.dtls.continueRecordSequenceFrom(0, recordSequence + 1);
              }
              // Pin even when cookie validation is explicitly disabled: the
              // selected ClientHello source owns this trusted no-cookie path.
              this.pinSendPeer(replyTo, "set-if-empty");
              log(this.dtls.sessionId, "send flight4");
              await new Flight4(
                this.transport,
                this.dtls,
                this.cipher,
                this.srtp,
              ).exec(handshake, clientHello, this.options.certificateRequest);
              // close/fatal during Flight4 must not continue HS
              if (!isActive()) return;
            }
          }
          break;
        // flight 5
        case HandshakeType.certificate_11:
        case HandshakeType.certificate_verify_15:
        case HandshakeType.client_key_exchange_16:
          {
            if (this.connected || this.associationTornDown) return;
            if (!isActive()) return;
            // A client Certificate / CertificateVerify this side did not ask
            // for (certificateRequest off) ends the handshake before it is
            // cached or handed to verifyRemoteCertificate.
            // Test: tests/e2e/self12_peer_auth_signature.test.ts "an unrequested client Certificate fails with unexpected_message before verifyRemoteCertificate"
            if (
              !this.options.certificateRequest &&
              handshake.msg_type !== HandshakeType.client_key_exchange_16
            ) {
              this.failLegacy12HandshakeVerification(
                new HandshakeVerificationError(
                  AlertDesc.UnexpectedMessage,
                  "client Certificate / CertificateVerify without a CertificateRequest",
                ),
              );
              return;
            }
            // Do not replace Flight6 on retransmitted Flight5 fragments —
            // ClientKeyExchange handler is idempotent via cache, but replacing
            // the instance mid-waitForReady would race Finished processing.
            if (!this.flight6) {
              this.flight6 = new Flight6(
                this.transport,
                this.dtls,
                this.cipher,
              );
            }
            try {
              this.flight6.handleHandshake(handshake);
            } catch (error) {
              if (!(error instanceof HandshakeVerificationError)) throw error;
              this.failLegacy12HandshakeVerification(error);
              return;
            }
            // An empty client Certificate fails with handshake_failure (and
            // the same reason) whether or not a verifier is set; the verifier
            // is only asked about a certificate.
            // Test: tests/e2e/self12_peer_auth_signature.test.ts "a client without a certificate answers a CertificateRequest with an empty Certificate; the server fails it with handshake_failure (verifier: %s)"
            if (
              handshake.msg_type === HandshakeType.certificate_11 &&
              !this.cipher.remoteCertificate
            ) {
              this.failLegacy12HandshakeVerification(
                new HandshakeVerificationError(
                  AlertDesc.HandshakeFailure,
                  CLIENT_SENT_NO_CERTIFICATE,
                ),
              );
              return;
            }
            // Reject the client certificate before our Finished is sent.
            if (
              handshake.msg_type === HandshakeType.certificate_11 &&
              !this.verifyRemoteCertificate()
            ) {
              return;
            }
            // With the extended master secret the keys wait for every client
            // message before the ClientKeyExchange; one that never arrives
            // fails with handshake_failure instead of a silent stall (the
            // Finished cannot be decrypted without the keys).
            // Test: tests/e2e/self12_peer_auth_boundaries.test.ts "a client message before the ClientKeyExchange that never arrives fails with handshake_failure (extended master secret)"
            if (
              handshake.msg_type === HandshakeType.client_key_exchange_16 &&
              !this.flight6.keysReady
            ) {
              const flight6 = this.flight6;
              try {
                await this.waitForReady(
                  () => flight6.keysReady || this.connected,
                );
              } catch {
                if (
                  !isActive() ||
                  this.handshakeStopped ||
                  this.associationTornDown ||
                  this.connected ||
                  this.flight6 !== flight6
                )
                  return;
                this.failLegacy12HandshakeVerification(
                  new HandshakeVerificationError(
                    AlertDesc.HandshakeFailure,
                    "client flight before ClientKeyExchange incomplete",
                  ),
                );
              }
            }
          }
          break;
        case HandshakeType.finished_20:
          {
            if (this.associationTornDown) return;
            if (this.connected) {
              // The client retransmitted Flight5: our Flight6 (ChangeCipherSpec
              // + Finished, which has no retransmission timer of its own) was
              // lost. Send it again (RFC 6347 §4.2.4) without re-entering the
              // connect path (onConnect fires once). Only the very Finished
              // that was verified re-triggers it.
              // A copy from an old ICE RX generation or a replaced handshake
              // does not make this side send again.
              if (
                isActive() &&
                !this.handshakeStopped &&
                this.flight6?.verifiedClientFinished?.equals(handshake.fragment)
              ) {
                log(
                  this.dtls.sessionId,
                  "resend flight6 for retransmitted Finished",
                );
                await this.flight6.exec();
              }
              return;
            }
            // The Finished decrypts only with the keys of a ClientKeyExchange,
            // which creates Flight6, so this wait normally resolves at once;
            // if it does not, the client flight is incomplete: fail with the
            // same handshake_failure as the gap wait below.
            try {
              await this.waitForReady(() => !!this.flight6);
            } catch (error) {
              if (
                !isActive() ||
                this.handshakeStopped ||
                this.associationTornDown ||
                this.connected
              )
                return;
              this.failLegacy12HandshakeVerification(
                new HandshakeVerificationError(
                  AlertDesc.HandshakeFailure,
                  `client flight incomplete: ${(error as Error).message}`,
                ),
              );
              return;
            }
            if (!isActive() || this.connected) return;
            this.flight6?.handleHandshake(handshake);

            // Every client message between the ClientHello and the Finished
            // (Certificate, ClientKeyExchange, CertificateVerify) must have
            // arrived; Flight5 retransmits fill gaps left by loss/reordering.
            // Flight5 retransmits get the whole waitForReady budget (~4.5 s)
            // to fill a gap. A gap that remains on the current handshake is
            // a missing message (e.g. CertificateVerify): fail with a fatal
            // alert instead of a silent teardown.
            try {
              await this.waitForReady(
                () => !!this.flight6?.clientFlightReceived(),
              );
            } catch (error) {
              if (
                !isActive() ||
                this.handshakeStopped ||
                this.associationTornDown ||
                this.connected
              )
                return;
              this.failLegacy12HandshakeVerification(
                new HandshakeVerificationError(
                  AlertDesc.HandshakeFailure,
                  `client flight incomplete: ${(error as Error).message}`,
                ),
              );
              return;
            }
            // close/fatal or an ICE generation change during waitForReady
            // must not verify, alert, Flight6.exec or onConnect: a stale
            // datagram's handler must not fail the current association.
            if (
              !isActive() ||
              this.handshakeStopped ||
              this.associationTornDown ||
              this.connected ||
              !this.flight6
            )
              return;
            if (
              this.options.verifyRemoteCertificate &&
              !this.options.certificateRequest &&
              !this.cipher.remoteCertificate
            ) {
              // A verifier needs the client certificate (certificateRequest).
              // With certificateRequest, a missing Certificate is judged by
              // verifyClientFlight like without a verifier.
              this.verifyRemoteCertificate();
              return;
            }
            // Peer authentication: CertificateVerify signature and client
            // Finished verify_data must pass before our Finished / connect.
            if (!this.flight6.verifiedClientFinished) {
              try {
                this.flight6.verifyClientFlight();
              } catch (error) {
                this.failLegacy12HandshakeVerification(error);
                return;
              }
            }
            await this.flight6?.exec();
            if (
              !isActive() ||
              this.handshakeStopped ||
              this.associationTornDown ||
              this.connected
            )
              return;

            if (!isActive()) return;
            this.connected = true;
            // Safety net: pin from last authenticated HS peer if Flight4 pin
            // was skipped (should not overwrite an existing pin after spoof).
            this.pinSendPeerFromTransportRinfo("set-if-empty");
            // Flight4 retransmit sleep (nextFlight=6) may still be pending even
            // after flight=6; cancel before onConnect for lifecycle completeness.
            this.cancelLegacy12FlightTimers();
            this.notify(this.onConnect);
            this.flushLegacy12EarlyAppData();
            if (!this.isCurrentRxGeneration(rxGeneration)) return;
            log(this.dtls.sessionId, "dtls connected");
          }
          break;
      }
    }
  };
}
