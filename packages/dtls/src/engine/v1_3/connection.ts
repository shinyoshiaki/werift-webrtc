/**
 * DTLS 1.3 endpoint (client or server) over direct datagrams.
 *
 * Single inheritance only:
 *   Dtls13Connection → Dtls13ConnectionBase (session state + lifecycle)
 *
 * Flight / record I/O live as functions with `this: Dtls13Host` (see host.ts).
 * Mutable crypto state stays in this stack; isolated from the DTLS 1.2 engine.
 */

import type { SessionTypes } from "../../cipher/suites/abstract";
import type { ClientKeyShare } from "../../cipher/tls13/keyExchange";
import { HandshakeType } from "../../handshake/const";
import { peerKeyFromAddr } from "../../handshake/extensions/cookie";
import { ClientHello } from "../../handshake/message/client/hello";
import { DtlsRandom } from "../../handshake/random";
import type { Transport } from "../../imports/common";
import { normalizePeerTuple } from "../../peer";
import { AlertDesc, ContentType } from "../../record/const";
import {
  encryptRecord,
  serializePlaintextRecord,
} from "../../record/v1_3/record";
import { Dtls13ConnectionBase } from "./connection-base";
import * as certificate from "./flight/certificate";
import * as clientFlight1 from "./flight/client/flight1";
import * as clientFlight4 from "./flight/client/flight4";
import * as clientFlight5 from "./flight/client/flight5";
import * as dispatch from "./flight/dispatch";
import * as finished from "./flight/finished";
import * as postHs from "./flight/post-hs";
import * as serverFlight2 from "./flight/server/flight2";
import * as serverFlight4 from "./flight/server/flight4";
import * as serverFlight5 from "./flight/server/flight5";
import * as flightTx from "./flight-tx";
import type { Dtls13HostMethods } from "./host";
import * as recordRx from "./record-rx";
import { HandshakeTranscript } from "./transcript";
import type { Dtls13Options } from "./types";

export type { AddressValidationMode, Dtls13Options } from "./types";

/** Map unspecified bind addresses to loopback for client peer pin / TX. */
function normalizeClientDest(addr: [string, number]): [string, number] {
  return normalizePeerTuple(addr);
}

/**
 * Material for dual-cookie-path resume into a fresh 1.3 engine: the
 * ClientHello on the wire and the secrets of each of its key_share entries
 * (ECDHE private key, ML-KEM decapsulation key for X25519MLKEM768).
 */
export type DualResumeClientHello = {
  clientHelloBody: Buffer;
  keyShares: ClientKeyShare[];
};

function copyClientKeyShare(share: ClientKeyShare): ClientKeyShare {
  return {
    group: share.group,
    keyExchange: Buffer.from(share.keyExchange),
    ecdhPrivateKey: Buffer.from(share.ecdhPrivateKey),
    // KeyObject is immutable; sharing the reference is safe
    mlKemPrivateKey: share.mlKemPrivateKey,
  };
}

export class Dtls13Connection
  extends Dtls13ConnectionBase
  implements Dtls13HostMethods
{
  constructor(options: Dtls13Options, sessionType: SessionTypes) {
    super(options, sessionType);
  }

  sendHandshakeFlight = flightTx.sendHandshakeFlight;
  nextEpoch0RecordSequence = flightTx.nextEpoch0RecordSequence;
  /** @internal */
  useEpoch0RecordSequence = flightTx.useEpoch0RecordSequence;
  rebuildPendingFlightFromRecords = flightTx.rebuildPendingFlightFromRecords;
  refragmentPendingFlightIfNeeded = flightTx.refragmentPendingFlightIfNeeded;
  consumeSendBudget = flightTx.consumeSendBudget;
  sendWithBudget = flightTx.sendWithBudget;
  computeRetransmitRtoMs = flightTx.computeRetransmitRtoMs;
  scheduleRetransmit = flightTx.scheduleRetransmit;
  doRetransmit = flightTx.doRetransmit;
  maxAckRecordsForMtu = flightTx.maxAckRecordsForMtu;
  sendAck = flightTx.sendAck;
  sendEmptyAck = flightTx.sendEmptyAck;
  sendFatalAlert = flightTx.sendFatalAlert;
  alertDescForHandshakeError = flightTx.alertDescForHandshakeError;
  failAuthenticatedHandshake = flightTx.failAuthenticatedHandshake;
  sendProtocolVersionAlert = flightTx.sendProtocolVersionAlert;
  noteHandshakeRecordForAck = flightTx.noteHandshakeRecordForAck;
  noteReplayForAck = flightTx.noteReplayForAck;

  handleDatagram = recordRx.handleDatagram;
  handleDatagramAsync = recordRx.handleDatagramAsync;
  processDatagramRecords = recordRx.processDatagramRecords;
  finishHandshakeRecordAck = recordRx.finishHandshakeRecordAck;
  hasProtectedWriteKeys = recordRx.hasProtectedWriteKeys;
  handleAck = recordRx.handleAck;
  processHandshakeBytes = recordRx.processHandshakeBytes;
  enqueueHandshake = recordRx.enqueueHandshake;
  resolveEpochCandidates = recordRx.resolveEpochCandidates;
  onPlaintextRecordAsync = recordRx.onPlaintextRecordAsync;
  onCiphertextRecordAsync = recordRx.onCiphertextRecordAsync;
  handleAlert = recordRx.handleAlert;
  isAllowedHandshake = recordRx.isAllowedHandshake;
  evictExpiredFragments = recordRx.evictExpiredFragments;
  reassemble = recordRx.reassemble;

  isExpectedHandshakeType = dispatch.isExpectedHandshakeType;
  dispatchHandshake = dispatch.dispatchHandshake;

  sendClientHello = clientFlight1.sendClientHello;
  buildClientHelloExtensions = clientFlight1.buildClientHelloExtensions;
  onServerHello = clientFlight4.onServerHello;
  onEncryptedExtensions = clientFlight4.onEncryptedExtensions;
  onCertificateRequest = clientFlight4.onCertificateRequest;
  onServerFinished = clientFlight5.onServerFinished;
  onClientHello = serverFlight4.onClientHello;
  sendServerFlight = serverFlight4.sendServerFlight;
  sendHelloRetryRequest = serverFlight2.sendHelloRetryRequest;
  buildHelloRetryRequestBody = serverFlight2.buildHelloRetryRequestBody;
  validateClientHelloAfterHrr = serverFlight2.validateClientHelloAfterHrr;
  onClientFinished = serverFlight5.onClientFinished;
  onCertificate = certificate.onCertificate;
  onCertificateVerify = certificate.onCertificateVerify;
  onFinished = finished.onFinished;
  onKeyUpdate = postHs.onKeyUpdate;
  onNewSessionTicket = postHs.onNewSessionTicket;
  keyUpdate = postHs.keyUpdate;
  nextAppEpoch = postHs.nextAppEpoch;

  async connect(): Promise<void> {
    if (this.role !== "client") {
      throw new Error("connect() is client-only");
    }
    // Pin the configured remote 5-tuple at connect (RFC 9147: no silent
    // migration). A forged HRR/ServerHello from another source must not
    // redirect ClientHello2 or subsequent TX.
    // Normalize wildcard bind addresses (0.0.0.0 / ::) to loopback so demux
    // matches the actual UDP source of local peers (tests set rinfo from
    // UdpTransport.address which is often 0.0.0.0:port).
    const raw = this.addrToTuple(this.peerFromTransport());
    if (raw) {
      const dest = normalizeClientDest(raw);
      this.peerAddr = dest;
      this.pinPeer(`${dest[0]}:${dest[1]}`, dest);
    }
    this.hsPhase = "wait_server_hello";
    await this.sendClientHello();
  }

  async send(buf: Buffer): Promise<void> {
    // closing/closed: Public API must fail immediately (close vs send race).
    if (this.closed || this.closing) {
      throw new Error("DTLS association is closed; cannot send");
    }
    if (!this.connected && this.writeEpoch < 3) {
      throw new Error("DTLS 1.3 not ready to send application data");
    }
    // TLS 1.3 / RFC 9147: after update_requested, send response KeyUpdate before
    // further application data. Hold app data while the response is deferred.
    if (this.deferredKeyUpdateResponse || this.keyUpdateResponseAfterAck) {
      throw new Error(
        "KeyUpdate response pending; application data blocked until response KeyUpdate is sent",
      );
    }
    const ep = this.epochs.get(this.writeEpoch);
    if (!ep?.writeKeys) throw new Error("no application write keys");
    const record = encryptRecord(buf, ContentType.applicationData, ep);
    const transport = this.options.transport as Transport & {
      sendApplication?: (
        data: Buffer,
        addr?: [string, number],
      ) => Promise<void>;
    };
    if (transport.sendApplication) {
      await transport.sendApplication(record, this.getSendAddr());
    } else {
      await transport.send(record, this.getSendAddr());
    }
  }

  exportKeyingMaterial(label: string, length: number): Buffer {
    if (!this.exporterMasterSecret) {
      throw new Error("exporter not available");
    }
    return this.keySchedule.exportKeyingMaterial(
      this.exporterMasterSecret,
      label,
      Buffer.alloc(0),
      length,
    );
  }

  extractSessionKeys(keyLength: number, saltLength: number) {
    const keyingMaterial = this.exportKeyingMaterial(
      "EXTRACTOR-dtls_srtp",
      keyLength * 2 + saltLength * 2,
    );
    const clientKey = keyingMaterial.subarray(0, keyLength);
    const serverKey = keyingMaterial.subarray(keyLength, keyLength * 2);
    const clientSalt = keyingMaterial.subarray(
      keyLength * 2,
      keyLength * 2 + saltLength,
    );
    const serverSalt = keyingMaterial.subarray(keyLength * 2 + saltLength);
    if (this.role === "client") {
      return {
        localKey: clientKey,
        localSalt: clientSalt,
        remoteKey: serverKey,
        remoteSalt: serverSalt,
      };
    }
    return {
      localKey: serverKey,
      localSalt: serverSalt,
      remoteKey: clientKey,
      remoteSalt: clientSalt,
    };
  }

  close() {
    if (this.closed) return;
    // Sync terminal + cancel RTO/prune/carrier timers before any notify.
    this.beginGracefulClose();
    // RFC 8446: best-effort close_notify. Do not hold carrier/teardown on a
    // stalled transport.send Promise — race notify against a short budget.
    this.finishGracefulCloseWithOptionalNotify();
  }

  /** Best-effort close_notify on current write epoch. */
  protected async sendCloseNotify(): Promise<void> {
    if (this.localCloseNotifySent) return;
    try {
      const alert = Buffer.from([1, AlertDesc.CloseNotify]); // warning level
      const ep = this.epochs.get(this.writeEpoch);
      if (ep?.writeKeys) {
        const record = encryptRecord(alert, ContentType.alert, ep);
        this.localCloseNotifySent = true;
        // `confirm`: wait until the OS took the datagram, so the close that
        // follows does not drop close_notify.
        await this.options.transport.send(record, this.getSendAddr(), {
          confirm: true,
        });
      } else if (!this.hasProtectedWriteKeys()) {
        const seq = this.nextEpoch0RecordSequence();
        const record = serializePlaintextRecord(
          ContentType.alert,
          0,
          seq,
          alert,
        );
        this.localCloseNotifySent = true;
        // `confirm`: wait until the OS took the datagram, so the close that
        // follows does not drop close_notify.
        await this.options.transport.send(record, this.getSendAddr(), {
          confirm: true,
        });
      }
    } catch {
      // ignore send failures during close
    }
  }

  /**
   * Kick off optional close_notify then free association resources even if
   * transport.send never settles (P2: hung Promise must not leak carrier).
   */
  private finishGracefulCloseWithOptionalNotify(): void {
    const canSendCloseNotify =
      !this.localCloseNotifySent &&
      !!this.epochs.get(this.writeEpoch)?.writeKeys;
    if (!canSendCloseNotify) {
      this.teardownAssociation();
      return;
    }
    const notify = this.sendCloseNotify().catch(() => {});
    // Prefer completing notify quickly; always teardown by budget so a hung
    // transport.send cannot leak carrier/timers (beginGracefulClose already
    // cancelled RTO/prune; teardown closes carrier).
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      this.teardownAssociation();
    };
    const timer = setTimeout(finish, 250);
    void notify.finally(() => {
      clearTimeout(timer);
      finish();
    });
  }

  /**
   * Peer sent close_notify: record boundary, stop retransmits, reply close_notify,
   * then full teardown so public state matches local close() (onClose + !connected).
   * Terminal (onClosing) is synchronous so Public API rejects before notify completes.
   */
  onPeerCloseNotify(epoch: number, sequenceNumber: number): void {
    this.peerCloseBoundary = { epoch, sequenceNumber };
    if (this.closed) return;
    // Snapshot whether we still need a reply *before* beginGracefulClose.
    const shouldReply =
      !this.localCloseNotifySent &&
      !!this.epochs.get(this.writeEpoch)?.writeKeys;
    this.beginGracefulClose();
    if (shouldReply) {
      this.finishGracefulCloseWithOptionalNotify();
      return;
    }
    this.teardownAssociation();
  }

  /**
   * Expected association peer key (pinned or provisional), for dual demux
   * before version commit. Undefined if no peer is associated yet.
   */
  getExpectedPeerKey(): string | undefined {
    return this.expectedPeerKey();
  }

  /** Pinned peer address tuple for association TX ownership (copy). */
  getPeerAddr(): [string, number] | undefined {
    return this.peerAddr
      ? ([this.peerAddr[0], this.peerAddr[1]] as [string, number])
      : undefined;
  }

  /**
   * True when `addr` matches the engine peer pin (or no pin is set yet).
   * Used by DtlsClient association dispatcher so spoofed SH cannot commit
   * version before the engine would drop the packet.
   */
  matchesAssociationPeer(
    addr?: [string, number] | { address?: string; port?: number } | string,
  ): boolean {
    return this.allowsAssociationPeer(peerKeyFromAddr(addr));
  }

  /** Test helper: pending retransmittable flight length. */
  getPendingFlightSize(): number {
    return this.pendingFlight.length;
  }

  /** Test helper: pending flight record numbers still awaiting full ACK. */
  getPendingFlightRecordCount(): number {
    return this.pendingFlightRecords.length;
  }

  /**
   * Dual-stack soft version transition: stop 1.3 timers / RX ownership without
   * permanently closing the carrier. Injected carriers (Epic 2) must remain
   * reusable when the association resumes a fresh 1.3 engine on the same
   * instance. Hard close() is only for association teardown.
   *
   * Prefer {@link parkForDualProbe} / unpark when HVR starts a dual probe so
   * original CH-A retransmit continues (RFC 9147 loss recovery).
   */
  releaseForVersionFallback(): void {
    // DTLS 1.2 was selected: the DTLS 1.3 key shares (incl. ML-KEM keys) are dead
    this.clientKeyShares = [];
    this.reassembler.clear();
    this.clearPendingFlight();
    this.cancelEpochPrune?.();
    this.cancelEpochPrune = undefined;
    this.carrier.cancelAllTimers();
    // Detach inject so this dead engine no longer receives SPED reinjects.
    // Do NOT carrier.close() — soft transition must not kill shared carriers.
    this.carrier.setInjectHandler(() => {});
    this.dualProbeParked = false;
    this.closed = true;
  }

  /**
   * Leave dual-probe park after association commits to DTLS 1.3 (genuine
   * SH/HRR for the original CH-A).
   *
   * Does **not** rebind transport.onData / carrier.inject — the dual
   * association keeps RX ownership and forwards to this engine via
   * {@link injectDatagram}. Stealing RX here would bypass association
   * closed/committed guards and late-packet policy.
   */
  unparkFromDualProbe(): void {
    this.dualProbeParked = false;
    this.closed = false;
  }

  /**
   * Dual probing: point carrier.inject at the association demux so SPED /
   * custom carriers do not bypass DtlsClient (which would complete 1.3 on the
   * parked engine while public engine13 stays undefined).
   */
  bindInjectToAssociation(
    handler: (
      bytes: Buffer,
      peer?: [string, number] | { address?: string; port?: number } | string,
    ) => void | Promise<void>,
  ): void {
    this.carrier.setInjectHandler(handler);
  }

  /** Handshake carrier (default or injected). Used by association dual demux. */
  getHandshakeCarrier() {
    return this.carrier;
  }

  /** True while dual-probing after HVR (CH-A retransmit still active). */
  isDualProbeParked(): boolean {
    return this.dualProbeParked;
  }

  /**
   * Snapshot the ClientHello already sent by this engine so dual association
   * can re-send the **same** CH (same random) with a DTLS 1.2 HVR cookie.
   * Creating a fresh CH would desync server flight2 remoteRandom / keying.
   */
  exportDualResumeClientHello(): DualResumeClientHello | undefined {
    if (this.role !== "client" || !this.firstClientHelloBody) return undefined;
    return {
      clientHelloBody: Buffer.from(this.firstClientHelloBody),
      keyShares: this.clientKeyShares.map(copyClientKeyShare),
    };
  }

  /**
   * Dual cookie path → DTLS 1.3 resume: adopt a ClientHello already on the wire
   * (with matching ECDHE key pair) so a subsequent ServerHello/HRR can continue
   * without re-sending CH1. Does not transmit.
   */
  primeFromSentClientHello(material: DualResumeClientHello): void {
    if (this.role !== "client") {
      throw new Error("primeFromSentClientHello is client-only");
    }
    if (this.connected) {
      throw new Error("primeFromSentClientHello: already connected");
    }
    // Engine may have been constructed fresh (closed=false); ensure RX is live.
    this.closed = false;

    const ch = ClientHello.deSerialize(material.clientHelloBody);
    this.clientRandom = DtlsRandom.from(ch.random as any);
    this.sessionId = Buffer.from(ch.sessionId ?? Buffer.alloc(0));
    this.clientKeyShares = material.keyShares.map(copyClientKeyShare);
    this.selectedGroup = undefined;
    this.initialKeyShareGroups = material.keyShares.map((s) => s.group);
    this.firstClientHelloBody = Buffer.from(material.clientHelloBody);
    this.transcript = new HandshakeTranscript();
    this.transcript.add(
      HandshakeType.client_hello_1,
      this.firstClientHelloBody,
    );
    this.messageSeq = 0;
    this.hsPhase = "wait_server_hello";
    this.clientOfferedExtensionTypes = new Set(
      ch.extensions.map((e) => e.type),
    );
    this.clientExpectsServerFlight = true;
    this.awaitingHrr = false;
    this.hrrCount = 0;

    const raw = this.addrToTuple(this.peerFromTransport());
    if (raw) {
      const dest = normalizeClientDest(raw);
      this.peerAddr = dest;
      this.pinPeer(`${dest[0]}:${dest[1]}`, dest);
    }
  }
}
