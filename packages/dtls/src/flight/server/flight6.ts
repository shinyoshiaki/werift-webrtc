import { signatures } from "../../cipher/const";
import { createCipher } from "../../cipher/create";
import {
  prfExtendedMasterSecret,
  prfMasterSecret,
  prfPreMasterSecret,
} from "../../cipher/prf";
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
  /** Keys (master secret + AEAD) were derived from the ClientKeyExchange. */
  private keysDerived = false;

  /** @internal The ClientKeyExchange keys were derived (see tryDeriveKeys). */
  get keysReady() {
    return this.keysDerived;
  }
  /**
   * Body of the client Finished that passed verification. A Finished
   * retransmitted after connect only re-triggers Flight6 when it is the same.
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
        // Verified in verifyClientFlight once the transcript before it is
        // complete (it may arrive before Certificate / ClientKeyExchange).
        log(this.dtls.sessionId, "certificate_verify received");
        break;
      case HandshakeType.client_key_exchange_16:
      case HandshakeType.finished_20:
        break;
    }
    // A late Certificate can complete the range the extended master secret
    // session_hash covers, so retry after every message.
    this.tryDeriveKeys();
  }

  /** message_seq of the cookie-validated ClientHello this flight answers. */
  private clientHelloSeq() {
    return this.dtls.handshakeCache[4]?.data.find(
      (h) => h.msg_type === HandshakeType.client_hello_1,
    )?.message_seq;
  }

  /**
   * Derive the master secret and AEAD keys from the ClientKeyExchange. With
   * the extended master secret, the session_hash covers ClientHello ..
   * ClientKeyExchange (RFC 7627 §3) and never the CertificateVerify, even
   * when it was received first, so the keys wait until every client message
   * before the ClientKeyExchange (the Certificate when requested) arrived.
   * Without it the master secret depends only on the ClientKeyExchange and
   * both randoms (RFC 5246 §8.1), so a reordered Flight5 (Certificate after
   * the Finished) does not have to wait for a retransmission.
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
   * The client flight up to its Finished has arrived without a gap (every
   * message_seq between the ClientHello and the Finished).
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
   * Authenticate the client flight before Flight6 / connect: the expected
   * messages in order, the CertificateVerify signature with the client
   * certificate key (RFC 5246 §7.4.8) and the client Finished verify_data
   * (§7.4.9). Throws {@link HandshakeVerificationError}.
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
    // certificateRequest: the client must authenticate with a certificate
    // and prove its key with CertificateVerify. An empty Certificate is
    // refused (RFC 5246 §7.4.6 leaves this to the server; werift requires
    // client authentication whenever it asks for it).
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
        // A certificate without its CertificateVerify fails the handshake
        // (RFC 5246 §7.4.8); any other shape is an unexpected message.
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
        // The supported_signature_algorithms sent in CertificateRequest.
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
    // A later flight (or close, flight 99) was reached: this flight is never
    // built again; doing so would move the handshake back to flight 6.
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
    // Every handshake message up to and including the (verified) client
    // Finished, cut by its message_seq: a message cached after it (e.g. a
    // plaintext message injected later) must not change the transcript.
    const clientFinished = this.dtls.handshakeCache[5]?.data.find(
      (h) => h.msg_type === HandshakeType.finished_20,
    );
    const cache = clientFinished
      ? this.dtls.transcriptBefore(5, clientFinished.message_seq, true)
      : this.dtls.transcriptBefore(6, 0);

    const localVerifyData = this.cipher.verifyData(cache);
    const finish = new Finished(localVerifyData);

    // RFC 6347 §4.1: the epoch-1 record sequence numbers start at 0, so the
    // first send of Finished is record 0 of epoch 1; a resent Flight6 (the
    // client repeated its flight) and application data take the following
    // numbers (none is used twice).
    this.dtls.epoch = 1;
    return this.createPacket([finish]);
  }

  /** Finished (epoch 1) is protected with this side's write keys. */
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

  // A ClientKeyExchange public key the curve rejects (wrong length, an
  // all-zero X25519 key or shared secret, a P-256 point off the curve) is an
  // illegal_parameter alert, not a silent teardown.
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
