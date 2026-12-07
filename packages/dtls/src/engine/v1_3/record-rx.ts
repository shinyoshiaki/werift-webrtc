import { HandshakeType } from "../../handshake/const";
import { peerKeyFromAddr } from "../../handshake/extensions/cookie";
import { Alert } from "../../handshake/message/alert";
import {
  type AckRecordNumber,
  DtlsAck,
  remainingAfterAck,
} from "../../handshake/message/tls13/ack";
import { AlertDesc, alertDescName, ContentType } from "../../record/const";
import { FragmentedHandshake } from "../../record/message/fragment";
import {
  DtlsDecodeError,
  DtlsReplayError,
  type EpochProtection,
  encryptRecord,
  parseNextRecord,
  serializePlaintextRecord,
} from "../../record/v1_3/record";
import {
  DtlsProtocolError,
  DtlsVersionSelected,
  ProtocolVersionError,
} from "../../version";
import { type Dtls13Host, isStaleRxGeneration } from "./host";
import {
  AUTHENTICATED_FRAGMENT_TTL_MS,
  log,
  MAX_ACK_RECORD_NUMBERS,
  MAX_HS_MESSAGE_BYTES,
  type ReceivedHandshake,
} from "./types";

/**
 * Record receive path: UDP datagrams → records → handshake reassembly → dispatch.
 * Inbound arrows in index.ts Figure 3; AEAD failures silent-drop, auth failures fatal.
 */
export function handleDatagram(
  this: Dtls13Host,

  data: Buffer,
  addr?: [string, number] | { address?: string; port?: number } | string,
  rxGeneration?: number,
): Promise<void> {
  if (this.closed) return Promise.resolve();
  // Serialize RX so concurrent UDP datagrams cannot race key install / inbox
  const buf = Buffer.from(data);
  const src = addr ?? this.peerFromTransport();
  const peer = peerKeyFromAddr(src);
  const peerAddr = this.addrToTuple(src);
  const acceptedGeneration = rxGeneration;
  const processed = this.rxChain.then(() => {
    if (this.carrier.isStaleInboundInject?.()) {
      return;
    }
    // ICE restart race: a datagram accepted before the restart must not act
    // on the post-restart association (state, fatal, app-data delivery).
    if (isStaleRxGeneration(this, acceptedGeneration)) return;
    return this.handleDatagramAsync(buf, peer, peerAddr, acceptedGeneration);
  });
  this.rxChain = processed.catch((e) => {
    // The receive operation may reject after ICE restart.  Its error belongs
    // to the accepted generation, so never fail the current association from
    // an obsolete queued continuation.
    if (isStaleRxGeneration(this, acceptedGeneration)) {
      log("drop stale DTLS 1.3 RX chain error", e);
      return;
    }
    // ProtocolVersionError / authenticated handshake failures already call fail()
    // or rethrow after failAuthenticatedHandshake. Unauthenticated errors are
    // discarded inside handleDatagramAsync and should not reach here often.
    if (
      e instanceof ProtocolVersionError ||
      e instanceof DtlsVersionSelected ||
      e instanceof DtlsProtocolError ||
      (e instanceof Error && e.name === "ProtocolVersionError") ||
      (e instanceof Error && e.name === "DtlsVersionSelected") ||
      (e instanceof Error && e.name === "DtlsProtocolError") ||
      (e instanceof Error && (e as any).dtlsAuthenticated === true)
    ) {
      try {
        this.fail(e instanceof Error ? e : new Error(String(e)));
      } catch {
        this.onError.execute(e instanceof Error ? e : new Error(String(e)));
      }
      return;
    }
    log("handleDatagram chain: silent discard", e);
  });
  return this.rxChain;
}

export async function handleDatagramAsync(
  this: Dtls13Host,

  data: Buffer,
  peerKey?: string,
  peerAddr?: [string, number],
  rxGeneration?: number,
): Promise<void> {
  if (this.closed) return;
  if (this.carrier.isStaleInboundInject?.()) return;
  if (isStaleRxGeneration(this, rxGeneration)) return;

  // Epic 1 peer gate:
  // - datagram-address: once provisional/pin, only that 5-tuple may deliver
  // - authenticated-single-peer: transport identity is the peer; do not drop
  //   addressless or alternate 5-tuple RX (ICE never exposes stable rinfo)
  if (!this.allowsAssociationPeer(peerKey)) {
    log(
      "drop datagram from non-association peer",
      peerKey,
      this.expectedPeerKey(),
      this.peerIdentityMode,
    );
    return;
  }

  // Temporary source for this datagram only (reply / cookie binding)
  this.currentPeerKey = peerKey;
  this.currentPeerAddr = peerAddr;
  this.currentDatagramBytes = data.length;
  this.currentDatagramFragmentRxBytes = 0;
  this.currentDatagramCounted = false;
  // Already-associated peer: count RX for anti-amp immediately
  const expected = this.expectedPeerKey();
  if (expected && peerKey === expected) {
    this.bytesReceived += data.length;
    this.currentDatagramCounted = true;
  }

  try {
    await this.processDatagramRecords(data, rxGeneration);
    flushDuplicateHandshakeReAck(this, rxGeneration);
  } finally {
    this.duplicateHandshakeReAckPending = false;
    this.currentPeerKey = undefined;
    this.currentPeerAddr = undefined;
    this.currentDatagramBytes = 0;
    this.currentDatagramCounted = false;
    this.currentMessagePriorRxBytes = 0;
    this.currentDatagramFragmentRxBytes = 0;
  }
}

/**
 * Re-ACK the already processed handshake messages (and fragments of them)
 * the datagram carried, after its records were noted for ACK, so a datagram
 * of many retransmitted fragments is answered once, not per record. One ACK
 * lists at most {@link maxAckRecordsForMtu} record numbers, oldest first:
 * when the queue holds more, further ACKs follow until it is empty, so the
 * newest record numbers of a large retransmitted datagram are acknowledged
 * too (RFC 9147 §7.1) instead of being left behind on every retransmission.
 * Test: tests/handshake/tls13/fragment_reassembly.test.ts "a fragment of an already processed message is not buffered and is re-ACKed once per datagram"
 * Test: tests/handshake/tls13/fragment_reassembly.test.ts "a replayed datagram of more records than one ACK holds is re-ACKed in several ACKs that list every record, on every retransmission"
 */
function flushDuplicateHandshakeReAck(
  host: Dtls13Host,
  rxGeneration: number | undefined,
): void {
  if (!host.duplicateHandshakeReAckPending) return;
  host.duplicateHandshakeReAckPending = false;
  if (host.closed || isStaleRxGeneration(host, rxGeneration)) return;
  void sendQueuedAcks(host)
    .then(() => completeServerHandshakeIfAcked(host))
    .catch((e) => log("re-ACK on dup handshake failed", e));
}

/**
 * Send ACKs until the queue of received record numbers is empty (each ACK
 * fits the MTU), stopping when an ACK cannot be sent.
 */
async function sendQueuedAcks(host: Dtls13Host): Promise<void> {
  // Bound the loop by the queue size at the start (each ACK lists >= 1)
  let remaining = host.receivedRecordNumbers.length;
  do {
    const sent = await host.sendAck();
    if (sent === 0) return;
    remaining -= sent;
  } while (
    remaining > 0 &&
    host.receivedRecordNumbers.length > 0 &&
    !host.closed
  );
}

/** Parse and dispatch all records in one UDP datagram. */
export async function processDatagramRecords(
  this: Dtls13Host,
  data: Buffer,
  rxGeneration?: number,
): Promise<void> {
  if (this.closed) return;
  if (this.carrier.isStaleInboundInject?.()) return;
  if (isStaleRxGeneration(this, rxGeneration)) return;
  this.evictExpiredFragments();
  let offset = 0;
  while (offset < data.length) {
    if (this.closed) return;
    // 同一 UDP datagram 内でも先行 record の callback が ICE restart を
    // 起こし得るため、次の record を parse/dispatch する直前に再確認する。
    if (isStaleRxGeneration(this, rxGeneration)) return;
    let rec;
    try {
      rec = parseNextRecord(data.subarray(offset), (low) =>
        this.resolveEpochCandidates(low),
      );
    } catch (e) {
      // Replay: re-ACK only if we previously successfully accepted this HS record
      // (anti-replay alone must not imply the record is acknowledged).
      if (
        e instanceof DtlsReplayError ||
        (e as Error)?.name === "DtlsReplayError"
      ) {
        const re = e as DtlsReplayError;
        log("drop replay/too-old record", re.message);
        if (re.consumed > 0) {
          offset += re.consumed;
          // Re-ACK once per datagram (flushed after all its records were
          // noted), so a retransmitted flight of several records with the
          // same record numbers yields one ACK listing them all.
          // Test: tests/handshake/tls13/fragment_reassembly.test.ts "a datagram of replayed handshake records with the same record numbers is re-ACKed once, listing every record"
          if (
            re.contentType === ContentType.handshake &&
            this.noteReplayForAck(re.epoch, re.sequenceNumber)
          ) {
            this.duplicateHandshakeReAckPending = true;
          }
          continue;
        }
        return;
      }
      // Decode / AEAD / missing-key errors from unauthenticated UDP: silent drop
      // (RFC 9147: invalid records are discarded without alert when not authenticated)
      log("drop invalid record", e instanceof Error ? e.message : String(e));
      return;
    }
    if (!rec) break;
    // epoch candidate の解決中に restart が起きた場合も、parse 済みの
    // record を旧 datagram の世代のまま dispatch しない。
    if (isStaleRxGeneration(this, rxGeneration)) return;
    offset += rec.consumed;
    try {
      // Order is critical (RFC 9147 §7):
      //   1) process/accept handshake content
      //   2) note record for current remote flight ACK list
      //   3) if handler requested ACK after this record, sendAck()
      // queueMicrotask cannot be used for (3): microtasks run before this
      // continuation, so Finished would be missing from the ACK.
      if (rec.kind === "plaintext") {
        const accepted = await this.onPlaintextRecordAsync(rec, rxGeneration);
        if (accepted && rec.contentType === ContentType.handshake) {
          // Finished の callback が ICE restart を起こしても、検証済み
          // handshake record の受理記録と ACK は先に確定させる。ここを
          // 世代チェックより後にすると、再送が replay 扱いになり、ACK
          // を返せないまま handshakeComplete に到達できない。
          await this.finishHandshakeRecordAck(
            rec.epoch,
            rec.sequenceNumber,
            rxGeneration,
          );
        }
        // record callback / application delivery の途中で restart した場合、
        // 同一 datagram に残る旧世代 record を新 association へ渡さない。
        if (isStaleRxGeneration(this, rxGeneration)) return;
      } else {
        const accepted = await this.onCiphertextRecordAsync(rec, rxGeneration);
        // A record whose handshake content was dropped (not ACKed) keeps its
        // record number in the replay window (RFC 9147 §4.5.1): the peer
        // retransmits that content in a new record (§5.2), which is processed
        // again. ACK and replay protection are independent.
        // Test: tests/handshake/tls13/fragment_reassembly.test.ts "a record whose fragment the full buffer refused is not ACKed, and the content retransmitted in a new record is buffered once a slot frees"
        if (accepted && rec.contentType === ContentType.handshake) {
          // Finished の検証後に世代が変わっても、受理記録を残して ACK
          // を処理する。以降の record は世代チェックで配送しない。
          await this.finishHandshakeRecordAck(
            rec.epoch,
            rec.sequenceNumber,
            rxGeneration,
          );
        }
        // AEAD 後の onData / handshake callback が await 中に restart した
        // 場合も、同一 datagram の後続 record を世代境界で打ち切る。
        if (isStaleRxGeneration(this, rxGeneration)) return;
      }
    } catch (e) {
      // A rejected async callback from an old generation must not become a
      // fatal error for the current association.
      if (isStaleRxGeneration(this, rxGeneration)) {
        log("drop stale DTLS 1.3 record error", e);
        return;
      }
      // Protocol version / dual selection / negotiation failures surface
      if (
        e instanceof ProtocolVersionError ||
        e instanceof DtlsVersionSelected ||
        e instanceof DtlsProtocolError ||
        (e instanceof Error && e.name === "ProtocolVersionError") ||
        (e instanceof Error && e.name === "DtlsVersionSelected") ||
        (e instanceof Error && e.name === "DtlsProtocolError")
      ) {
        if (e instanceof DtlsVersionSelected) throw e;
        if (e instanceof ProtocolVersionError) {
          // Dual-stack selection signals are handled by association layer
          if (this.isPreCookieUnvalidatedServer()) {
            log(
              "pre-cookie protocol_version from unvalidated source (no fail)",
              e.message,
            );
            return;
          }
          throw e;
        }
        // DtlsProtocolError
        if (this.isPreCookieUnvalidatedServer() && rec.kind === "plaintext") {
          // RFC 9147: invalid cookie → illegal_parameter alert to this source,
          // but never fail() the association (other attempts must survive).
          const pe = e as DtlsProtocolError;
          if (
            pe.alertDescription === AlertDesc.IllegalParameter ||
            /invalid DTLS cookie|illegal_parameter/i.test(pe.message)
          ) {
            try {
              // Must target the source of *this* datagram (B), never A's
              // pendingFlightReplyTo from an earlier HRR.
              await this.sendFatalAlert(
                pe.alertDescription ?? AlertDesc.IllegalParameter,
                this.currentPeerAddr,
              );
            } catch {
              // best-effort alert
            }
          }
          log(
            "pre-cookie protocol error from unvalidated source (no fail)",
            pe.message,
          );
          return;
        }
        await this.failAuthenticatedHandshake(
          e instanceof Error ? e : new Error(String(e)),
          rxGeneration,
        );
        return;
      }
      // AEAD already succeeded for ciphertext → authenticated content.
      // Crypto/transcript failures must fatal-alert and fail() immediately
      // (not wait for peer retransmit timeout).
      if (rec.kind === "ciphertext") {
        await this.failAuthenticatedHandshake(
          e instanceof Error ? e : new Error(String(e)),
          rxGeneration,
        );
        return;
      }
      // Plaintext epoch-0: promote local negotiation/semantic failures, but
      // never fail() the association before cookie validation (dtls-cookie).
      if (
        e instanceof Error &&
        /illegal_parameter|handshake_failure|missing_extension|protocol|no overlapping|not offered|not allowed|mismatch|forbidden|unsolicited|unsupported cipher|unsupported version|signature scheme|all-zero|low-order|invalid point|ECDH|key_share/i.test(
          e.message,
        )
      ) {
        if (this.isPreCookieUnvalidatedServer()) {
          log(
            "pre-cookie semantic error from unvalidated source (no fail)",
            e.message,
          );
          return;
        }
        await this.failAuthenticatedHandshake(
          e instanceof DtlsProtocolError ? e : new DtlsProtocolError(e.message),
          rxGeneration,
        );
        return;
      }
      log(
        "drop unauthenticated plaintext process error",
        e instanceof Error ? e.message : String(e),
      );
      return;
    }
  }
}

/**
 * After AEAD-validated (or otherwise authenticated) handshake processing fails:
 * send a fatal alert and tear down. Marks error so outer handlers do not
 * treat it as forged-UDP discard.
 */
export function resolveEpochCandidates(
  this: Dtls13Host,
  low: number,
): EpochProtection[] {
  const withRead: EpochProtection[] = [];
  const withWriteOnly: EpochProtection[] = [];
  for (const ep of this.epochs.values()) {
    if ((ep.epoch & 0x03) !== low) continue;
    if (ep.readKeys) withRead.push(ep);
    else if (ep.writeKeys) withWriteOnly.push(ep);
  }
  // Prefer read-key epochs; include write-only as last resort (e.g. ACK demux)
  return [...withRead, ...withWriteOnly].sort((a, b) => b.epoch - a.epoch);
}

/**
 * Server handshakeComplete: client Finished received and every accepted
 * inbound handshake record (Certificate / CertificateVerify / Finished) has
 * been covered by an ACK that was actually sent. An empty ACK queue is not
 * enough: an ACK still in flight or whose send failed has already left the
 * queue. Also called after a re-ACK of a retransmitted record, because the
 * first ACK may have failed (e.g. its send was rejected when the carrier
 * generation changed during Finished processing).
 */
function completeServerHandshakeIfAcked(host: Dtls13Host): void {
  if (
    host.role === "server" &&
    host.peerFinishedReceived &&
    host.receivedRecordNumbers.length === 0 &&
    host.unackedHandshakeRecords.size === 0
  ) {
    host.markHandshakeComplete();
  }
}

/**
 * After a handshake record is accepted: note for ACK, then optionally ACK and
 * post-ACK actions (KeyUpdate response). Order is fixed so Finished/KeyUpdate
 * record numbers are present in the ACK (RFC 9147 §7 / §8).
 */
export async function finishHandshakeRecordAck(
  this: Dtls13Host,

  epoch: number,
  sequenceNumber: number,
  acceptedGeneration?: number,
): Promise<void> {
  const needIntermediate = this.noteHandshakeRecordForAck(
    epoch,
    sequenceNumber,
  );
  // Intermediate ACK when accumulator is full (large fragmented Certificate)
  if (needIntermediate && !this.ackAfterCurrentRecord) {
    await this.sendAck();
  }
  if (this.ackAfterCurrentRecord) {
    this.ackAfterCurrentRecord = false;
    // Drain pending ACK numbers across MTU-sized datagrams. Stop when a
    // send makes no progress (e.g. even one RecordNumber cannot fit).
    while (this.receivedRecordNumbers.length > 0) {
      const sent = await this.sendAck();
      if (sent === 0) {
        break;
      }
    }
    completeServerHandshakeIfAcked(this);
    // RFC 9147: response KeyUpdate is not an implicit ACK of peer KeyUpdate.
    // If our own KeyUpdate is still un-ACKed, defer the response until after
    // handleAck → applyPendingKeyUpdateWrite (crossed update_requested).
    if (this.keyUpdateResponseAfterAck) {
      this.keyUpdateResponseAfterAck = false;
      if (this.pendingKeyUpdateWrite) {
        this.deferredKeyUpdateResponse = true;
        log("defer KeyUpdate response until own KeyUpdate is ACK'd");
      } else {
        try {
          await this.keyUpdate(false);
        } catch (e) {
          if (!isStaleRxGeneration(this, acceptedGeneration)) {
            this.fail(e instanceof Error ? e : new Error(String(e)));
          }
        }
      }
    }
  }
}

/**
 * @returns true if handshake content was accepted (reassembled and/or queued)
 * so the containing DTLS record may be listed in a subsequent ACK.
 */
/**
 * True once we have (or had) protected traffic keys — epoch-0 ACK/alert must
 * not affect protected state (RFC 9147).
 */
export function hasProtectedWriteKeys(this: Dtls13Host): boolean {
  return this.writeEpoch >= 2 || this.connected;
}

export async function onPlaintextRecordAsync(
  this: Dtls13Host,
  rec: {
    contentType: number;
    epoch: number;
    sequenceNumber: number;
    fragment: Buffer;
  },
  acceptedGeneration?: number,
): Promise<boolean> {
  // Only epoch 0 plaintext is valid for DTLS 1.3 handshake bootstrap
  if (rec.epoch !== 0) {
    log("drop plaintext with non-zero epoch", rec.epoch);
    return false;
  }
  // Epoch-0 ACK/alert is plaintext (unauthenticated AEAD).
  // After protected keys: never process (forged close / retransmit DoS).
  if (
    this.hasProtectedWriteKeys() &&
    (rec.contentType === ContentType.ack ||
      rec.contentType === ContentType.alert)
  ) {
    log("drop unauthenticated epoch-0 ACK/alert after protected state");
    return false;
  }
  if (rec.contentType === ContentType.alert) {
    // Pre-keys: only accept from an associated peer (client pin at connect,
    // post-cookie provisional/pin, or authenticated-single-peer / ICE where
    // the transport is the identity and no 5-tuple pin exists).
    // Server pre-cookie datagram-address: drop (listener DoS).
    if (!this.hasAssociationPeerAuth()) {
      log(
        "drop epoch-0 alert from unassociated peer (no association fatal)",
        this.currentPeerKey,
        this.expectedPeerKey(),
      );
      return false;
    }
    if (!this.allowsAssociationPeer(this.currentPeerKey)) {
      log(
        "drop epoch-0 alert from non-association peer",
        this.currentPeerKey,
        this.expectedPeerKey(),
      );
      return false;
    }
    this.handleAlert(rec.fragment, 0, rec.sequenceNumber, acceptedGeneration);
    return false;
  }
  if (rec.contentType === ContentType.ack) {
    // Pre-keys empty/forged ACK from random sources: only associated peer.
    const expected = this.expectedPeerKey();
    if (!expected || !this.allowsAssociationPeer(this.currentPeerKey)) {
      log("drop epoch-0 ACK from unassociated peer");
      return false;
    }
    this.handleAck(rec.fragment, 0, acceptedGeneration);
    return false;
  }
  if (rec.contentType === ContentType.handshake) {
    // After fully connected, ignore late epoch-0 handshake (except soft dual path)
    if (this.connected) {
      log("drop epoch-0 handshake after connected");
      return false;
    }
    if (rec.fragment.length === 0) {
      // Epoch-0 empty HS is noise; do not fail pre-cookie association
      log("drop empty epoch-0 handshake content");
      return false;
    }
    return this.processHandshakeBytes(rec.fragment, 0);
  }
  return false;
}

/**
 * @returns true if handshake content was accepted for ACK purposes.
 */
export async function onCiphertextRecordAsync(
  this: Dtls13Host,
  rec: {
    contentType: number;
    epoch: number;
    sequenceNumber: number;
    content: Buffer;
  },
  acceptedGeneration?: number,
): Promise<boolean> {
  switch (rec.contentType) {
    case ContentType.handshake:
      // RFC 8446: zero-length Handshake after deprotection → unexpected_message
      if (rec.content.length === 0) {
        throw new DtlsProtocolError(
          "unexpected_message: empty handshake content after AEAD",
          AlertDesc.UnexpectedMessage,
        );
      }
      return this.processHandshakeBytes(rec.content, rec.epoch);
    case ContentType.applicationData:
      // RFC 9147: ignore data with (epoch,seq) greater than close_notify's
      // (not mere receive order — UDP may reorder)
      if (this.peerCloseBoundary) {
        const b = this.peerCloseBoundary;
        if (
          rec.epoch > b.epoch ||
          (rec.epoch === b.epoch && rec.sequenceNumber > b.sequenceNumber)
        ) {
          log(
            "ignore application data after close_notify boundary",
            rec.epoch,
            rec.sequenceNumber,
          );
          return false;
        }
      }
      if (!this.connected) {
        // UDP reorder: epoch-3 app data before markConnected.
        // Bound buffer to prevent pre-Finished memory DoS (RFC 9147: buffer or discard).
        if (!this.bufferEarlyAppData(rec.content)) {
          log(
            "drop early app data: buffer limit",
            this.earlyAppData.length,
            this.earlyAppDataBytes,
          );
          return false;
        }
        return false;
      }
      this.onData.execute(rec.content);
      return false;
    case ContentType.ack:
      this.handleAck(rec.content, rec.epoch, acceptedGeneration);
      return false;
    case ContentType.alert:
      // RFC 8446: zero-length Alert after deprotection → unexpected_message
      if (rec.content.length === 0) {
        throw new DtlsProtocolError(
          "unexpected_message: empty alert content after AEAD",
          AlertDesc.UnexpectedMessage,
        );
      }
      this.handleAlert(
        rec.content,
        rec.epoch,
        rec.sequenceNumber,
        acceptedGeneration,
      );
      return false;
    default:
      // AEAD-authenticated unknown type is fatal (not silent ignore)
      throw new DtlsProtocolError(
        `unexpected_message: unexpected content type ${rec.contentType} after AEAD`,
        AlertDesc.UnexpectedMessage,
      );
  }
}

/**
 * TLS 1.3 / RFC 8446 alert handling:
 * - close_notify: peer write closed at (epoch,seq); data after that pair ignored
 * - user_canceled: closure alert (warning); wait for close_notify
 * - other error descriptions: fatal regardless of legacy level
 * - malformed / truncated alert → decode_error fatal
 */
export function handleAlert(
  this: Dtls13Host,

  fragment: Buffer,
  receivedEpoch: number,
  sequenceNumber = 0,
  acceptedGeneration?: number,
) {
  // Epoch-0: only reached when onPlaintextRecord verified associated peer
  // and pre-protected-keys. Epoch>0: AEAD-authenticated.
  if (fragment.length < 2) {
    // Unauthenticated truncated alert must not kill association.
    if (receivedEpoch === 0) {
      log("drop truncated epoch-0 alert");
      return;
    }
    if (!isStaleRxGeneration(this, acceptedGeneration)) {
      this.fail(new Error("decode_error: truncated alert"));
    }
    return;
  }
  let alert: Alert;
  try {
    alert = Alert.deSerialize(fragment);
  } catch {
    if (receivedEpoch === 0) {
      log("drop malformed epoch-0 alert");
      return;
    }
    if (!isStaleRxGeneration(this, acceptedGeneration)) {
      this.fail(new Error("decode_error: malformed alert"));
    }
    return;
  }
  log(
    "alert",
    alert.level,
    alert.description,
    "epoch",
    receivedEpoch,
    "seq",
    sequenceNumber,
  );

  // Decryption authenticates the record, but not its ICE generation.  A
  // close_notify/fatal Alert accepted before restart must not close or fail
  // the association that owns the newer generation.
  if (isStaleRxGeneration(this, acceptedGeneration)) {
    log("drop stale authenticated alert", acceptedGeneration);
    return;
  }

  if (alert.description === AlertDesc.CloseNotify) {
    // RFC 9147: record epoch/seq boundary for reordered app data; then align
    // public lifecycle with local close() (onClose, timers, connected=false).
    // Epoch>0: AEAD-authenticated. Epoch-0 only if pre-keys + associated peer
    // (onPlaintextRecord gate); post-keys epoch-0 never reaches here.
    log("peer close_notify", receivedEpoch, sequenceNumber);
    this.onPeerCloseNotify(receivedEpoch, sequenceNumber);
    return;
  }

  if (alert.description === AlertDesc.UserCanceled) {
    // Closure alert (typically warning); often followed by close_notify
    log("peer user_canceled");
    return;
  }

  if (alert.description === AlertDesc.ProtocolVersion) {
    if (!isStaleRxGeneration(this, acceptedGeneration)) {
      this.fail(
        new ProtocolVersionError(
          "peer rejected protocol version (alert protocol_version)",
        ),
      );
    }
    return;
  }

  // TLS 1.3: error alerts are fatal regardless of AlertLevel
  if (!isStaleRxGeneration(this, acceptedGeneration)) {
    this.fail(
      new Error(
        `fatal alert ${alert.description} (${alertDescName(alert.description) ?? "unknown"})`,
      ),
    );
  }
}

/**
 * @param receivedEpoch epoch of the ACK record itself.
 * Higher-epoch RecordNumbers are ignored (not used to ACK protected flights).
 * RFC 9147 Erratum 8108 (Reported, not verified) would terminate with
 * illegal_parameter instead; this stack follows verified errata only.
 */
export function handleAck(
  this: Dtls13Host,
  content: Buffer,
  receivedEpoch: number,
  acceptedGeneration?: number,
) {
  try {
    const ack = DtlsAck.deSerialize(content, {
      strict: receivedEpoch >= 2,
    });
    log("received ACK", ack.recordNumbers.length, "on epoch", receivedEpoch);
    if (this.pendingFlightRecords.length === 0 && !this.pendingServerHello) {
      return;
    }
    // RFC 9147 §7: empty ACK acknowledges nothing — retransmit unacked flight
    // Do not let unauthenticated epoch-0 empty ACKs drive retransmit once protected.
    if (ack.recordNumbers.length === 0) {
      if (receivedEpoch === 0 && this.hasProtectedWriteKeys()) {
        log("ignore empty epoch-0 ACK after protected state");
        return;
      }
      log("empty ACK: retransmit pending flight (does not clear)");
      if (this.pendingFlight.length > 0 || this.pendingServerHello) {
        void this.doRetransmit();
      }
      return;
    }
    // RFC 9147: do not apply RecordNumbers whose epoch exceeds the ACK's
    // own epoch (blocks a plaintext ACK from completing an encrypted flight).
    const applicable = ack.recordNumbers.filter(
      (r) => r.epoch <= receivedEpoch,
    );
    if (applicable.length === 0) {
      log("ACK ignored: all record_numbers exceed received epoch");
      return;
    }
    if (applicable.length < ack.recordNumbers.length) {
      log(
        "ACK filtered higher-epoch record_numbers",
        ack.recordNumbers.length - applicable.length,
      );
    }
    const before = this.pendingFlightRecords.length;
    // Drop ACK'd records (and their wire bytes) so retransmit never resends them
    if (
      this.pendingFlightRecordBytes.length === this.pendingFlightRecords.length
    ) {
      const acked = new Set(
        applicable.map((r) => `${r.epoch}:${r.sequenceNumber}`),
      );
      // A retransmission renumbers the record (RFC 9147 §5.2): an ACK of any
      // number it was sent under acknowledges it.
      const aligned =
        this.pendingFlightRecordAliases.length ===
          this.pendingFlightRecords.length &&
        this.pendingFlightRecordContent.length ===
          this.pendingFlightRecords.length;
      const keptRecs: AckRecordNumber[] = [];
      const keptBytes: Buffer[] = [];
      const keptContent: Buffer[] = [];
      const keptAliases: string[][] = [];
      for (let i = 0; i < this.pendingFlightRecords.length; i++) {
        const r = this.pendingFlightRecords[i];
        const keys = aligned
          ? this.pendingFlightRecordAliases[i]
          : [`${r.epoch}:${r.sequenceNumber}`];
        if (!keys.some((key) => acked.has(key))) {
          keptRecs.push(r);
          keptBytes.push(this.pendingFlightRecordBytes[i]);
          if (aligned) {
            keptContent.push(this.pendingFlightRecordContent[i]);
            keptAliases.push(this.pendingFlightRecordAliases[i]);
          }
        }
      }
      this.pendingFlightRecords = keptRecs;
      this.pendingFlightRecordBytes = keptBytes;
      this.pendingFlightRecordContent = keptContent;
      this.pendingFlightRecordAliases = keptAliases;
    } else {
      this.pendingFlightRecords = remainingAfterAck(
        this.pendingFlightRecords,
        applicable,
      );
      this.pendingFlightRecordBytes = [];
      this.pendingFlightRecordContent = [];
      this.pendingFlightRecordAliases = [];
    }
    // Rebuild datagrams from remaining individual records only (selective TX)
    this.rebuildPendingFlightFromRecords();
    if (this.pendingFlightRecords.length === before) {
      log("ACK ignored: no pending flight records matched");
      return;
    }
    if (this.pendingFlightRecords.length > 0) {
      log(
        "partial ACK: still pending",
        this.pendingFlightRecords.length,
        "of",
        before,
      );
      // Nudge retransmit timer so unacked records go out promptly
      this.scheduleRetransmit();
      return;
    }
    // Fully ACK'd (local outbound flight). Do not clear receivedRecordNumbers —
    // that tracks remote inbound records still needing ACK emission.
    this.clearPendingFlight();
    if (this.role === "client" && this.localFinishedSent) {
      this.markHandshakeComplete();
    }
    // RFC 9147 §8: only after KeyUpdate is ACK'd may we send with new keys
    this.applyPendingKeyUpdateWrite();
    // Crossed update_requested: send deferred response now that own KU is ACK'd
    if (this.deferredKeyUpdateResponse && !this.pendingKeyUpdateWrite) {
      this.deferredKeyUpdateResponse = false;
      void this.keyUpdate(false).catch((e) => {
        if (!isStaleRxGeneration(this, acceptedGeneration)) {
          this.fail(e instanceof Error ? e : new Error(String(e)));
        }
      });
    }
  } catch (e) {
    if (receivedEpoch >= 2) {
      throw new DtlsProtocolError(
        "decode_error: malformed ACK",
        AlertDesc.DecodeError,
      );
    }
    log("bad ACK", e);
  }
}

/**
 * @returns true if at least one handshake fragment was accepted (for ACK).
 */
export async function processHandshakeBytes(
  this: Dtls13Host,

  raw: Buffer,
  epoch: number,
): Promise<boolean> {
  let offset = 0;
  // The record is ACKed only when every fragment in it was buffered,
  // completed a message or was a retransmission of a processed message: a
  // record with a dropped fragment stays unacknowledged, so the peer resends
  // the whole record (RFC 9147 §7).
  // Test: tests/handshake/tls13/fragment_reassembly.test.ts "a record with two fragments, one refused by the full buffer, is not ACKed and its retransmission buffers both"
  let accepted = false;
  let dropped = false;
  while (offset < raw.length) {
    const remaining = raw.length - offset;
    if (remaining === 0) break;
    if (remaining < 12) {
      throw new DtlsDecodeError(
        `handshake header truncated: need 12 bytes, have ${remaining}`,
      );
    }
    // fragment_length is at offset+9 (3 bytes) within 12-byte header
    const fragmentLength = raw.readUIntBE(offset + 9, 3);
    const total = 12 + fragmentLength;
    if (remaining < total) {
      throw new DtlsDecodeError(
        `handshake fragment truncated: need ${total}, have ${remaining}`,
      );
    }
    const hs = FragmentedHandshake.deSerialize(
      raw.subarray(offset, offset + total),
    );
    if (hs.fragment_length !== hs.fragment.length) {
      throw new DtlsDecodeError(
        `handshake fragment_length mismatch: header ${hs.fragment_length}, body ${hs.fragment.length}`,
      );
    }
    offset += total;
    // Epoch 0: coarse allowlist only (unauthenticated DoS surface).
    // Epoch ≥ 2: AEAD-authenticated — always pass to the handshake state
    // machine so wrong-order / wrong-role types become unexpected_message
    // (RFC 8446), not silent drop.
    if (epoch === 0 && !this.isAllowedHandshake(hs.msg_type, epoch)) {
      log("drop disallowed epoch-0 handshake", hs.msg_type);
      continue;
    }
    // Structure first, also for a message already processed: a contradictory
    // header in an authenticated record stays fatal.
    // Test: tests/handshake/tls13/fragment_reassembly.test.ts "an authenticated fragment of a processed message with a range beyond its length is fatal"
    assertFragmentHeader(hs);
    // A retransmission (or a fragment of one) of a message already processed:
    // only re-ACK. Buffering it would keep a partial copy until the TTL and
    // fill the buffer with flights that are already done.
    // Test: tests/handshake/tls13/fragment_reassembly.test.ts "a fragment of an already processed message is not buffered and is re-ACKed once per datagram"
    if (isProcessedHandshake(this, hs)) {
      this.duplicateHandshakeReAckPending = true;
      accepted = true;
      continue;
    }
    // An empty fragment of a longer message carries nothing to buffer:
    // taken as is, so it does not hold back the ACK of its record.
    // Test: tests/handshake/tls13/fragment_reassembly.test.ts "a record with an empty fragment of a partial message is ACKed"
    if (hs.fragment_length === 0 && hs.length > 0) {
      accepted = true;
      continue;
    }
    const { complete, buffered } = this.reassemble(hs, epoch);
    // A dropped fragment is not acknowledged, so the peer retransmits it
    // (RFC 9147 §7: only processed or buffered handshake data is ACKed).
    if (!complete && !buffered) {
      dropped = true;
      continue;
    }
    accepted = true;
    if (complete) {
      // Queue by message_seq for reorder safety (RFC 9147 §5.2)
      await this.enqueueHandshake(complete, epoch);
    }
  }
  return accepted && !dropped;
}

/**
 * Throws for a handshake fragment header that contradicts itself (message
 * length over {@link MAX_HS_MESSAGE_BYTES}, body length, range beyond the
 * message): a broken peer, fatal in an authenticated record and dropped at
 * epoch 0.
 */
function assertFragmentHeader(hs: FragmentedHandshake): void {
  if (hs.length < 0 || hs.length > MAX_HS_MESSAGE_BYTES) {
    throw new Error(
      `handshake message length ${hs.length} exceeds limit ${MAX_HS_MESSAGE_BYTES}`,
    );
  }
  if (hs.fragment_length !== hs.fragment.length) {
    throw new Error("fragment_length does not match buffer size");
  }
  if (
    hs.fragment_offset < 0 ||
    hs.fragment_length < 0 ||
    hs.fragment_offset + hs.fragment_length > hs.length
  ) {
    throw new Error(
      `invalid fragment range offset=${hs.fragment_offset} length=${hs.fragment_length} total=${hs.length}`,
    );
  }
}

/**
 * Epoch-0 only: restrict which handshake types may be processed without AEAD.
 * Authenticated epochs rely on `isExpectedHandshakeType` in dispatchHandshake.
 */
export function isAllowedHandshake(
  this: Dtls13Host,
  msgType: number,
  epoch: number,
): boolean {
  // Epoch 0 plaintext: only ClientHello / ServerHello (HRR) / HelloVerifyRequest
  if (epoch === 0) {
    if (this.role === "server") {
      return msgType === HandshakeType.client_hello_1;
    }
    return (
      msgType === HandshakeType.server_hello_2 ||
      msgType === HandshakeType.hello_verify_request_3
    );
  }
  // Authenticated epochs: defer to state machine
  return true;
}

/**
 * The handshake message (or fragment) was already processed: its
 * message_seq is below the next expected one. An unassociated server waiting
 * for a ClientHello is the exception: a new ClientHello is a fresh attempt
 * from any source (see {@link enqueueHandshake}), so it is reassembled.
 * Test: tests/handshake/tls13/fragment_reassembly.test.ts "a fragmented new ClientHello1 of an unassociated server is still reassembled"
 */
function isProcessedHandshake(
  host: Dtls13Host,
  hs: FragmentedHandshake,
): boolean {
  if (hs.message_seq >= host.nextReceiveSeq) return false;
  return !isFreshClientHelloAttempt(host, hs);
}

function isFreshClientHelloAttempt(
  host: Dtls13Host,
  hs: FragmentedHandshake,
): boolean {
  return (
    host.role === "server" &&
    !host.expectedPeerKey() &&
    hs.msg_type === HandshakeType.client_hello_1 &&
    host.hsPhase === "wait_client_hello"
  );
}

export async function enqueueHandshake(
  this: Dtls13Host,

  hs: FragmentedHandshake,
  epoch: number,
): Promise<void> {
  // Unassociated server (no provisional/pin): a new ClientHello is a fresh
  // cookie attempt from any source — do not treat message_seq 0 as a duplicate
  // of a prior attacker's abandoned CH (return-routability / DoS resistance).
  // The rewind is undone when that ClientHello is refused (throws), so a
  // refused duplicate CH1 cannot strand a queued CH2 behind message_seq 0.
  // Test: tests/handshake/tls13/pre_cookie_and_validation.test.ts "a refused duplicate ClientHello1 does not rewind message_seq past a queued ClientHello2"
  let rewound:
    | { nextReceiveSeq: number; inbox: [number, ReceivedHandshake][] }
    | undefined;
  if (isFreshClientHelloAttempt(this, hs)) {
    if (hs.message_seq < this.nextReceiveSeq) {
      rewound = {
        nextReceiveSeq: this.nextReceiveSeq,
        inbox: [...this.handshakeInbox],
      };
      this.nextReceiveSeq = hs.message_seq;
      this.handshakeInbox.clear();
    }
  }
  const seq = hs.message_seq;
  if (seq < this.nextReceiveSeq) {
    // Duplicate handshake message (flight retransmit) — re-ACK (once per
    // datagram, after its records were noted) so the sender advances
    this.duplicateHandshakeReAckPending = true;
    return;
  }
  if (seq > this.nextReceiveSeq) {
    this.handshakeInbox.set(seq, { handshake: hs, epoch });
    // Bound inbox size
    if (this.handshakeInbox.size > 32) {
      throw new Error(
        "handshake inbox overflow (too many out-of-order messages)",
      );
    }
    return;
  }
  // seq === nextReceiveSeq
  try {
    await this.dispatchHandshake(hs, epoch);
  } catch (e) {
    if (rewound) {
      this.nextReceiveSeq = rewound.nextReceiveSeq;
      this.handshakeInbox.clear();
      for (const [s, queued] of rewound.inbox)
        this.handshakeInbox.set(s, queued);
    }
    throw e;
  }
  this.nextReceiveSeq += 1;
  // Drain consecutive queued messages using the epoch captured at enqueue
  while (this.handshakeInbox.has(this.nextReceiveSeq)) {
    const queued = this.handshakeInbox.get(this.nextReceiveSeq)!;
    this.handshakeInbox.delete(this.nextReceiveSeq);
    await this.dispatchHandshake(queued.handshake, queued.epoch);
    this.nextReceiveSeq += 1;
  }
}

export function evictExpiredFragments(this: Dtls13Host): void {
  this.reassembler.evictExpired();
}

/**
 * Hand one handshake fragment of a record of `epoch` to the reassembler.
 * A fragment header that contradicts itself (length over the limit, body
 * length, range beyond the message) is a broken peer: it throws, which is
 * fatal in an authenticated record and a silent drop at epoch 0. A
 * well-formed fragment never throws: a repeated or overlapping one merges
 * into the received ranges, and an inconsistent one or one over a buffer
 * limit is dropped (`buffered: false`) with a debug log, so a retransmitting
 * peer is never cut off (the 1.2 policy).
 * Test: tests/handshake/tls13/fragment_reassembly.test.ts
 */
export function reassemble(
  this: Dtls13Host,
  hs: FragmentedHandshake,
  epoch: number,
): { complete: FragmentedHandshake | null; buffered: boolean } {
  assertFragmentHeader(hs);

  // DTLSPlaintext header (13) + handshake header (12) + fragment
  const wireBytes = 13 + 12 + hs.fragment_length;
  const sourceKey = this.currentPeerKey ?? "unknown";
  const sourceScoped =
    epoch === 0 && this.peerIdentityMode === "datagram-address";
  const result = this.reassembler.addFrom(hs, epoch, {
    key: sourceKey,
    wireBytes,
    // Epoch 0 on an address-identified association: each source reassembles
    // its own messages, so another connection attempt to an unassociated
    // server cannot merge into or remove (with an unfragmented copy) a
    // partial ClientHello. Over ICE (authenticated-single-peer) the transport
    // is the peer and the address may change with the nominated pair, so the
    // fragments stay in one partition.
    // Test: tests/handshake/tls13/fragment_reassembly.test.ts "an unassociated server reassembles same-shaped ClientHellos of two sources apart"
    // Test: tests/handshake/tls13/fragment_reassembly.test.ts "over ICE (authenticated-single-peer) the fragments of one ClientHello from two addresses are reassembled together"
    scope: sourceScoped ? sourceKey : undefined,
    // A partial message of an authenticated epoch keeps its ACKed fragments
    // as long as the peer may retransmit the rest; epoch 0 keeps the short
    // lifetime from the first fragment (pre-authentication DoS resistance).
    // Test: tests/handshake/tls13/fragment_ttl.test.ts "an authenticated partial message whose missing fragment arrives after FRAGMENT_TTL_MS still completes"
    lifetimeMs: epoch >= 1 ? AUTHENTICATED_FRAGMENT_TTL_MS : undefined,
    // Epoch 0 of one source: a fragment that contradicts its partial message
    // is that source's new ClientHello (a new connection attempt from the same
    // address), so it starts the message over instead of being dropped until
    // the old one expires. Epoch-0 fragments are never ACKed, so the old
    // attempt (if still alive) resends all of its fragments. A spoofed
    // source can already plant a blocking partial message for 30 s with one
    // datagram; restarting does not make that worse (it must keep sending,
    // and the victim's complete resend still completes).
    // Test: tests/handshake/tls13/fragment_reassembly.test.ts "a new ClientHello from the same source replaces its contradicting partial ClientHello without waiting for it to expire"
    restartOnConflict: sourceScoped,
  });
  if (!result.buffered) {
    // Unfragmented message (or a dropped fragment): no prior bytes
    return { complete: result.message ?? null, buffered: false };
  }
  this.currentDatagramFragmentRxBytes += wireBytes;
  if (!result.message) return { complete: null, buffered: true };
  // Fragments received in this very datagram are already part of
  // currentDatagramBytes: count only the ones from earlier datagrams.
  this.currentMessagePriorRxBytes = Math.max(
    0,
    result.sourceWireBytes - this.currentDatagramFragmentRxBytes,
  );
  return { complete: result.message, buffered: true };
}
