import { signatures } from "../../cipher/const";
import { createCipher } from "../../cipher/create";
import { prfPreMasterSecret } from "../../cipher/preMasterSecret";
import { prfExtendedMasterSecret, prfMasterSecret } from "../../cipher/prf";
import {
  CLIENT_SENT_NO_CERTIFICATE,
  decodePeerCertificate,
  HandshakeVerificationError,
  signatureSchemeOf,
  verifyCertificateVerify12,
  verifyFinished12,
} from "../../cipher/signature12";
import type { CipherContext } from "../../context/cipher";
import type { DtlsContext } from "../../context/dtls";
import type { TransportContext } from "../../context/transport";
import { HandshakeType } from "../../handshake/const";
import { Certificate } from "../../handshake/message/certificate";
import { ChangeCipherSpec } from "../../handshake/message/changeCipherSpec";
import { CertificateVerify } from "../../handshake/message/client/certificateVerify";
import { ClientKeyExchange } from "../../handshake/message/client/keyExchange";
import { Finished } from "../../handshake/message/finished";
import { debug } from "../../imports/common";
import type { FlightDatagram } from "../../record/builder";
import { AlertDesc, ContentType } from "../../record/const";
import type { FragmentedHandshake } from "../../record/message/fragment";
import type { DtlsPlaintext } from "../../record/message/plaintext";
import { Flight } from "../flight";

const log = debug("werift-dtls : packages/dtls/flight/server/flight6.ts");

export class Flight6 extends Flight {
  private cipher: CipherContext;
  private keysDerived = false;

  /** @internal */
  get keysReady() {
    return this.keysDerived;
  }
  /**
   * Body of the verified client Finished (a repeat of it re-sends Flight6).
   * @see tests/e2e/self12_peer_auth_generation.test.ts "only a copy from the current RX generation makes the connected server resend Flight6"
   */
  verifiedClientFinished?: Buffer;

  constructor(udp: TransportContext, dtls: DtlsContext, cipher: CipherContext) {
    super(udp, dtls, 6);
    this.cipher = cipher;
  }

  handleHandshake(handshake: FragmentedHandshake) {
    // Flight5 retransmits re-deliver the same msg_type. Transcript cache is
    // de-duped, but ClientKeyExchange handler derives masterSecret + init AEAD
    // — re-running after keys exist would re-init cipher mid-association.
    const alreadyCached = !!this.dtls.handshakeCache[5]?.data.some(
      (t) => t.msg_type === handshake.msg_type,
    );
    this.dtls.bufferHandshakeCache([handshake], false, 5);
    if (alreadyCached) {
      log(
        this.dtls.sessionId,
        "skip duplicate Flight5 handshake handler",
        handshake.msg_type,
      );
      return;
    }

    switch (handshake.msg_type) {
      case HandshakeType.certificate_11:
        {
          const message = decodePeerCertificate(handshake.fragment);
          log(this.dtls.sessionId, "handshake certificate", message);
          this.cipher.remoteCertificate = message.certificateList[0];
        }
        break;
      case HandshakeType.certificate_verify_15:
        // Test: tests/e2e/self12_peer_auth_compat.test.ts "reordered and duplicated flights (CertificateVerify before ClientKeyExchange) connect with EMS"
        log(this.dtls.sessionId, "certificate_verify received");
        break;
      case HandshakeType.client_key_exchange_16:
      case HandshakeType.finished_20:
        break;
    }
    // Test: tests/e2e/self12_peer_auth_compat.test.ts "certificateRequest with extendedMasterSecret=%s connects"
    this.tryDeriveKeys();
  }

  private clientHelloSeq() {
    return this.dtls.handshakeCache[4]?.data.find(
      (h) => h.msg_type === HandshakeType.client_hello_1,
    )?.message_seq;
  }

  /**
   * Derive the keys once the ClientKeyExchange (and, with the extended master
   * secret, every message before it: RFC 7627 §3) arrived.
   * @see tests/e2e/self12_peer_auth_compat.test.ts "certificateRequest with extendedMasterSecret=%s connects"
   * @see tests/e2e/self12_peer_auth_compat.test.ts "reordered and duplicated flights (CertificateVerify before ClientKeyExchange) connect with EMS"
   */
  private tryDeriveKeys() {
    if (this.keysDerived) return;
    const chSeq = this.clientHelloSeq();
    const cke = this.dtls.handshakeCache[5]?.data.find(
      (h) => h.msg_type === HandshakeType.client_key_exchange_16,
    );
    if (chSeq === undefined || !cke) return;
    const extendedMasterSecret =
      !!this.dtls.options.extendedMasterSecret &&
      this.dtls.remoteExtendedMasterSecret;
    if (
      extendedMasterSecret &&
      !this.dtls.receivedRange(5, chSeq + 1, cke.message_seq).complete
    ) {
      log(this.dtls.sessionId, "ClientKeyExchange waits for earlier messages");
      return;
    }
    let message: ClientKeyExchange;
    try {
      message = ClientKeyExchange.deSerialize(cke.fragment);
    } catch {
      throw new HandshakeVerificationError(
        AlertDesc.DecodeError,
        "malformed ClientKeyExchange",
      );
    }
    deriveKeys(
      this.dtls,
      this.cipher,
      message,
      extendedMasterSecret
        ? this.dtls.transcriptBefore(5, cke.message_seq, true)
        : Buffer.alloc(0),
    );
    this.keysDerived = true;
  }

  /**
   * No message_seq gap between the ClientHello and the client Finished.
   * @see tests/e2e/self12_peer_auth_boundaries.test.ts "a CertificateVerify gap that retransmissions never fill → server handshake_failure alert"
   */
  clientFlightReceived() {
    const chSeq = this.clientHelloSeq();
    const finished = this.dtls.handshakeCache[5]?.data.find(
      (h) => h.msg_type === HandshakeType.finished_20,
    );
    if (chSeq === undefined || !finished) return false;
    return this.dtls.receivedRange(5, chSeq + 1, finished.message_seq).complete;
  }

  /**
   * Check the client flight order, CertificateVerify (RFC 5246 §7.4.8) and
   * Finished (§7.4.9) before Flight6.
   * @throws {@link HandshakeVerificationError}
   * @see tests/e2e/self12_peer_auth_signature.test.ts "client key does not match its %s certificate → server decrypt_error, no Flight6"
   */
  verifyClientFlight() {
    const chSeq = this.clientHelloSeq();
    const finished = this.dtls.handshakeCache[5]?.data.find(
      (h) => h.msg_type === HandshakeType.finished_20,
    );
    if (chSeq === undefined || !finished) {
      throw new HandshakeVerificationError(
        AlertDesc.UnexpectedMessage,
        "client Finished without ClientHello",
      );
    }
    const { messages, complete } = this.dtls.receivedRange(
      5,
      chSeq + 1,
      finished.message_seq,
    );
    const extra = (this.dtls.handshakeCache[5]?.data ?? []).filter(
      (h) => !messages.includes(h),
    );
    if (!complete || extra.length > 0) {
      throw new HandshakeVerificationError(
        AlertDesc.UnexpectedMessage,
        "client flight is incomplete or out of order",
      );
    }
    // werift requires the authentication it requests (RFC 5246 §7.4.6
    // leaves an empty Certificate to the server).
    const certificateRequested = !!this.dtls.options.certificateRequest;
    const expected = [
      certificateRequested && HandshakeType.certificate_11,
      HandshakeType.client_key_exchange_16,
      certificateRequested && HandshakeType.certificate_verify_15,
      HandshakeType.finished_20,
    ].filter((t): t is Exclude<typeof t, false> => typeof t === "number");
    const actual = messages.map((h) => h.msg_type);
    if (
      certificateRequested &&
      actual.includes(HandshakeType.certificate_11) &&
      !this.cipher.remoteCertificate
    ) {
      throw new HandshakeVerificationError(
        AlertDesc.HandshakeFailure,
        CLIENT_SENT_NO_CERTIFICATE,
      );
    }
    if (
      actual.length !== expected.length ||
      actual.some((t, i) => t !== expected[i])
    ) {
      throw new HandshakeVerificationError(
        // Test: tests/e2e/self12_peer_auth_signature.test.ts "client sends a Certificate without CertificateVerify → server handshake_failure"
        certificateRequested &&
          !actual.includes(HandshakeType.certificate_verify_15)
          ? AlertDesc.HandshakeFailure
          : AlertDesc.UnexpectedMessage,
        `unexpected client flight [${actual.join(",")}], expected [${expected.join(",")}]`,
      );
    }
    if (!this.keysDerived) {
      throw new HandshakeVerificationError(
        AlertDesc.UnexpectedMessage,
        "client Finished before ClientKeyExchange keys",
      );
    }

    if (certificateRequested) {
      const cv = messages.find(
        (h) => h.msg_type === HandshakeType.certificate_verify_15,
      )!;
      let message: CertificateVerify;
      try {
        message = CertificateVerify.deSerialize(cv.fragment);
      } catch {
        throw new HandshakeVerificationError(
          AlertDesc.DecodeError,
          "malformed CertificateVerify",
        );
      }
      verifyCertificateVerify12({
        certDer: this.cipher.remoteCertificate!,
        transcript: this.dtls.transcriptBefore(5, cv.message_seq),
        algorithm: message.algorithm,
        signature: message.signature,
        // Test: tests/e2e/self12_peer_auth_signature.test.ts "CertificateVerify algorithm outside CertificateRequest → server illegal_parameter"
        allowed: signatures.map(signatureSchemeOf),
      });
      log(this.dtls.sessionId, "certificate_verify verified");
    }

    verifyFinished12(
      this.cipher.remoteVerifyData(
        this.dtls.transcriptBefore(5, finished.message_seq),
      ),
      finished.fragment,
    );
    this.verifiedClientFinished = Buffer.from(finished.fragment);
    log(this.dtls.sessionId, "client finished verified");
  }

  async exec() {
    // Test: tests/e2e/self12_server_flight_reentry.test.ts "Flight6.exec after the flights were aborted (flight 99) sends nothing"
    if (this.dtls.flight > 6) {
      log(this.dtls.sessionId, "flight6 after flight", this.dtls.flight);
      return;
    }
    if (this.dtls.flight === 6) {
      log(this.dtls.sessionId, "flight6 twice");
      this.resendLastFlight();
      return;
    }
    this.dtls.flight = 6;

    const messages = [this.sendChangeCipherSpec(), this.sendFinished()];
    this.dtls.lastMessage = messages;
    await this.transmit(messages);
  }

  private sendChangeCipherSpec(): FlightDatagram {
    return [
      {
        type: ContentType.changeCipherSpec,
        epoch: this.dtls.epoch,
        fragment: ChangeCipherSpec.createEmpty().serialize(),
      },
    ];
  }

  private sendFinished(): FlightDatagram {
    // Test: tests/cipher/signature12.test.ts "cuts the transcript by message_seq whatever order the messages were cached in"
    const clientFinished = this.dtls.handshakeCache[5]?.data.find(
      (h) => h.msg_type === HandshakeType.finished_20,
    );
    const cache = clientFinished
      ? this.dtls.transcriptBefore(5, clientFinished.message_seq, true)
      : this.dtls.transcriptBefore(6, 0);

    const localVerifyData = this.cipher.verifyData(cache);
    const finish = new Finished(localVerifyData);

    // Test: tests/record/sequenceNumber.test.ts "%s の Finished は epoch 1 の 0 番で、epoch 1 の番号は重複しない"
    this.dtls.epoch = 1;
    return this.createPacket([finish]);
  }

  protected override sealRecord(record: DtlsPlaintext): Buffer {
    if (record.recordLayerHeader.epoch === 0) return record.serialize();
    return this.cipher.encryptPacket(record).serialize();
  }
}

function deriveKeys(
  dtls: DtlsContext,
  cipher: CipherContext,
  message: ClientKeyExchange,
  sessionHash: Buffer,
) {
  cipher.remoteKeyPair = {
    curve: cipher.namedCurve,
    publicKey: message.publicKey,
  };
  if (
    !cipher.remoteKeyPair.publicKey ||
    !cipher.localKeyPair ||
    !cipher.remoteRandom ||
    !cipher.localRandom
  )
    throw new Error("not exist");

  // Test: tests/e2e/self12_peer_auth_signature.test.ts "an invalid ECDHE public key fails with illegal_parameter (both roles: %s receives it)"
  let preMasterSecret: Buffer;
  try {
    preMasterSecret = prfPreMasterSecret(
      cipher.remoteKeyPair.publicKey,
      cipher.localKeyPair.privateKey,
      cipher.localKeyPair.curve,
    );
  } catch (error) {
    throw new HandshakeVerificationError(
      AlertDesc.IllegalParameter,
      `invalid ClientKeyExchange public key: ${(error as Error).message}`,
    );
  }

  log(
    dtls.sessionId,
    "extendedMasterSecret",
    dtls.options.extendedMasterSecret,
    dtls.remoteExtendedMasterSecret,
  );

  cipher.masterSecret =
    dtls.options.extendedMasterSecret && dtls.remoteExtendedMasterSecret
      ? prfExtendedMasterSecret(preMasterSecret, sessionHash)
      : prfMasterSecret(
          preMasterSecret,
          cipher.remoteRandom.serialize(),
          cipher.localRandom.serialize(),
        );

  cipher.cipher = createCipher(cipher.cipherSuite!);
  cipher.cipher.init(
    cipher.masterSecret,
    cipher.localRandom.serialize(),
    cipher.remoteRandom.serialize(),
  );
  log(dtls.sessionId, "setup cipher", cipher.cipher.summary);
}
