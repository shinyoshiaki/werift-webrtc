import {
  CurveType,
  SignatureAlgorithm,
  SignatureScheme,
  signatures,
} from "../../cipher/const";
import { createCipher } from "../../cipher/create";
import { generateKeyPair } from "../../cipher/namedCurve";
import {
  prfExtendedMasterSecret,
  prfMasterSecret,
  prfPreMasterSecret,
} from "../../cipher/prf";
import {
  decodePeerCertificate,
  HandshakeVerificationError,
  SERVER_SENT_NO_CERTIFICATE,
  signatureSchemeOf,
  verifyFinished12,
  verifyServerKeyExchangeSignature,
} from "../../cipher/signature12";
import type { CipherContext } from "../../context/cipher";
import type { DtlsContext } from "../../context/dtls";
import { SrtpContext } from "../../context/srtp";
import type { TransportContext } from "../../context/transport";
import { HandshakeType } from "../../handshake/const";
import { EllipticCurves } from "../../handshake/extensions/ellipticCurves";
import { ExtendedMasterSecret } from "../../handshake/extensions/extendedMasterSecret";
import { RenegotiationIndication } from "../../handshake/extensions/renegotiationIndication";
import { Signature } from "../../handshake/extensions/signature";
import { UseSRTP } from "../../handshake/extensions/useSrtp";
import { Certificate } from "../../handshake/message/certificate";
import { ChangeCipherSpec } from "../../handshake/message/changeCipherSpec";
import { CertificateVerify } from "../../handshake/message/client/certificateVerify";
import { ClientHello } from "../../handshake/message/client/hello";
import { ClientKeyExchange } from "../../handshake/message/client/keyExchange";
import { Finished } from "../../handshake/message/finished";
import { ServerCertificateRequest } from "../../handshake/message/server/certificateRequest";
import { ServerHello } from "../../handshake/message/server/hello";
import { ServerHelloDone } from "../../handshake/message/server/helloDone";
import { ServerKeyExchange } from "../../handshake/message/server/keyExchange";
import { DtlsRandom } from "../../handshake/random";
import { isStandardHandshakeValidation } from "../../handshake/validation";
import { debug, type SrtpProfile } from "../../imports/rtp";
import type { FlightDatagram } from "../../record/builder";
import { AlertDesc, ContentType } from "../../record/const";
import type { FragmentedHandshake } from "../../record/message/fragment";
import type { DtlsPlaintext } from "../../record/message/plaintext";
import { Flight } from "../flight";

const log = debug(
  "werift-dtls : packages/dtls/src/flight/client/flight5.ts : log",
);

export class Flight5 extends Flight {
  private cipher: CipherContext;
  private srtp: SrtpContext;
  /**
   * The server flight (ServerHello .. ServerHelloDone) passed the order and
   * ServerKeyExchange signature checks; Flight5 may be sent.
   */
  serverFlightVerified = false;

  constructor(
    udp: TransportContext,
    dtls: DtlsContext,
    cipher: CipherContext,
    srtp: SrtpContext,
  ) {
    super(udp, dtls, 5, 7);
    this.cipher = cipher;
    this.srtp = srtp;
  }

  handleHandshake(handshake: FragmentedHandshake) {
    // Flight4 retransmits re-deliver the same msg_type. bufferHandshakeCache
    // already de-dupes the transcript, but handlers must not re-run either:
    // ServerKeyExchange regenerates ECDHE localKeyPair — a second apply after
    // Flight5.exec would desync ClientKeyExchange public key from cipher state.
    const alreadyCached = !!this.dtls.handshakeCache[4]?.data.some(
      (t) => t.msg_type === handshake.msg_type,
    );
    this.dtls.bufferHandshakeCache([handshake], false, 4);
    if (alreadyCached) {
      log(
        this.dtls.sessionId,
        "skip duplicate Flight4 handshake handler",
        handshake.msg_type,
      );
      return;
    }

    const message = decodeServerFlightMessage(handshake);

    if (message) {
      handlers[message.msgType]({
        dtls: this.dtls,
        cipher: this.cipher,
        srtp: this.srtp,
      })(message);
    }
  }

  private cachedServerMessage(type: number) {
    return this.dtls.handshakeCache[4]?.data.find((h) => h.msg_type === type);
  }

  /**
   * Transcript the server Finished is verified over (every handshake message
   * up to and including this side's Finished), fixed when Flight5 is built.
   */
  private finishedTranscript?: Buffer;

  /**
   * signature_algorithms (16-bit schemes) of the ClientHello this client
   * sent: the pure 1.2 list or the dual-stack 1.3 list (which adds
   * rsa_pss_rsae_sha256 a TLS 1.2 server may pick for ServerKeyExchange).
   */
  private offeredSignatureSchemes(): number[] {
    const hello = this.dtls.sortedHandshakeCache.find(
      (h) => h.msg_type === HandshakeType.client_hello_1,
    );
    const ext = hello
      ? ClientHello.deSerialize(hello.fragment).extensions.find(
          (e) => e.type === Signature.type,
        )
      : undefined;
    if (!ext || ext.data.length < 2) return signatures.map(signatureSchemeOf);
    const len = ext.data.readUInt16BE(0);
    const schemes: number[] = [];
    for (let i = 2; i + 1 < Math.min(ext.data.length, 2 + len); i += 2) {
      schemes.push(ext.data.readUInt16BE(i));
    }
    return schemes;
  }

  /**
   * Named groups this client offered in the supported_groups
   * (elliptic_curves) extension of the ClientHello the server answered;
   * undefined when the ClientHello carried none (RFC 8422 §4: then the server
   * may choose any group).
   */
  private offeredNamedGroups(): number[] | undefined {
    const hello = this.dtls.sortedHandshakeCache.find(
      (h) => h.msg_type === HandshakeType.client_hello_1,
    );
    const ext = hello
      ? ClientHello.deSerialize(hello.fragment).extensions.find(
          (e) => e.type === EllipticCurves.type,
        )
      : undefined;
    if (!ext || ext.data.length < 2) return undefined;
    const len = ext.data.readUInt16BE(0);
    const groups: number[] = [];
    for (let i = 2; i + 1 < Math.min(ext.data.length, 2 + len); i += 2) {
      groups.push(ext.data.readUInt16BE(i));
    }
    return groups;
  }

  /**
   * Every server message between ServerHello and ServerHelloDone arrived
   * (no message_seq gap), so the flight can be verified.
   */
  serverFlightReceived() {
    const hello = this.cachedServerMessage(HandshakeType.server_hello_2);
    const done = this.cachedServerMessage(HandshakeType.server_hello_done_14);
    if (!hello || !done) return false;
    return this.dtls.receivedRange(4, hello.message_seq, done.message_seq)
      .complete;
  }

  /**
   * Authenticate the server flight before sending Flight5: ServerHello,
   * Certificate, ServerKeyExchange, optional CertificateRequest and
   * ServerHelloDone in this order, and the ServerKeyExchange signature over
   * `client_random || server_random || ServerECDHParams` made with the key
   * of the server certificate (RFC 5246 §7.4.3, RFC 8422 §5.4).
   * Throws {@link HandshakeVerificationError}.
   */
  verifyServerFlight() {
    const hello = this.cachedServerMessage(HandshakeType.server_hello_2);
    const done = this.cachedServerMessage(HandshakeType.server_hello_done_14);
    if (!hello || !done) {
      throw new HandshakeVerificationError(
        AlertDesc.UnexpectedMessage,
        "server flight without ServerHello / ServerHelloDone",
      );
    }
    const { messages, complete } = this.dtls.receivedRange(
      4,
      hello.message_seq,
      done.message_seq,
    );
    const extra = (this.dtls.handshakeCache[4]?.data ?? []).filter(
      (h) => !messages.includes(h),
    );
    const actual = messages.map((h) => h.msg_type);
    const expected = [
      HandshakeType.server_hello_2,
      HandshakeType.certificate_11,
      HandshakeType.server_key_exchange_12,
      ...(actual.includes(HandshakeType.certificate_request_13)
        ? [HandshakeType.certificate_request_13]
        : []),
      HandshakeType.server_hello_done_14,
    ];
    if (
      !complete ||
      extra.length > 0 ||
      actual.length !== expected.length ||
      actual.some((t, i) => t !== expected[i])
    ) {
      throw new HandshakeVerificationError(
        AlertDesc.UnexpectedMessage,
        `unexpected server flight [${actual.join(",")}], expected [${expected.join(",")}]`,
      );
    }
    if (!this.cipher.remoteCertificate) {
      throw new HandshakeVerificationError(
        AlertDesc.HandshakeFailure,
        SERVER_SENT_NO_CERTIFICATE,
      );
    }
    const ske = messages.find(
      (h) => h.msg_type === HandshakeType.server_key_exchange_12,
    )!;
    let message: ServerKeyExchange;
    try {
      message = ServerKeyExchange.deSerialize(ske.fragment);
      if (
        message.publicKey.length !== message.publicKeyLength ||
        message.signature.length !== message.signatureLength ||
        ske.fragment.length !==
          4 + message.publicKeyLength + 4 + message.signatureLength
      ) {
        throw new Error("length mismatch");
      }
    } catch {
      throw new HandshakeVerificationError(
        AlertDesc.DecodeError,
        "malformed ServerKeyExchange",
      );
    }
    // RFC 8422 §5.4: the server's ECDHE parameters must use a named curve
    // from the client's supported_groups (and the named_curve form).
    const offeredGroups = this.offeredNamedGroups();
    if (
      message.ellipticCurveType !== CurveType.named_curve_3 ||
      (offeredGroups && !offeredGroups.includes(message.namedCurve))
    ) {
      throw new HandshakeVerificationError(
        AlertDesc.IllegalParameter,
        `ServerKeyExchange: curve ${message.ellipticCurveType}/${message.namedCurve} was not offered`,
      );
    }
    verifyServerKeyExchangeSignature({
      certDer: this.cipher.remoteCertificate,
      clientRandom: this.cipher.localRandom.serialize(),
      serverRandom: this.cipher.remoteRandom.serialize(),
      serverKeyExchangeBody: ske.fragment,
      hashAlgorithm: message.hashAlgorithm,
      signatureAlgorithm: message.signatureAlgorithm,
      signature: message.signature,
      cipherSuite: this.cipher.cipherSuite,
      offered: this.offeredSignatureSchemes(),
    });
    // Adopt the server's ECDHE share only now that it is authenticated.
    log(this.dtls.sessionId, "selected curve", message.namedCurve);
    try {
      this.cipher.localKeyPair = generateKeyPair(message.namedCurve);
    } catch {
      throw new HandshakeVerificationError(
        AlertDesc.IllegalParameter,
        `ServerKeyExchange: unsupported named curve ${message.namedCurve}`,
      );
    }
    this.cipher.remoteKeyPair = {
      curve: message.namedCurve,
      publicKey: message.publicKey,
    };
    if (
      this.dtls.requestedCertificateTypes.length > 0 &&
      this.hasLocalCertificate
    ) {
      this.assertCertificateRequestSatisfiable();
    }
    this.serverFlightVerified = true;
    log(this.dtls.sessionId, "ServerKeyExchange signature verified");
  }

  /**
   * Whether this client has a certificate and key to authenticate with. A
   * client without one answers a CertificateRequest with an empty
   * Certificate and no CertificateVerify (RFC 5246 §7.4.6); the server
   * decides whether that is acceptable (werift's fails it with
   * handshake_failure).
   * Test: tests/e2e/self12_peer_auth_signature.test.ts "a client without a certificate answers a CertificateRequest with an empty Certificate; the server fails it with handshake_failure (verifier: %s)"
   */
  private get hasLocalCertificate() {
    return (
      !!this.cipher.localCert &&
      !!this.cipher.localPrivateKey &&
      !!this.cipher.signedSignatureHash
    );
  }

  /**
   * RFC 5246 §7.4.4 / §7.4.8: the certificate this client sends must be of a
   * type the CertificateRequest lists, and its CertificateVerify must use a
   * signature algorithm the CertificateRequest lists; otherwise the handshake
   * fails with insufficient_security before Flight5 is sent (as pion/dtls),
   * instead of sending a CertificateVerify the server must reject.
   * Test: tests/e2e/self12_peer_auth_signature.test.ts "a CertificateRequest that does not list this client's certificate type or signature algorithm fails with insufficient_security ($name)"
   */
  private assertCertificateRequestSatisfiable() {
    // The pair the CertificateVerify is actually signed with (sha256).
    const local = this.cipher.signedSignatureHash;
    const certificateType =
      local?.signature === SignatureAlgorithm.ecdsa_3
        ? 64 // ecdsa_sign
        : local?.signature === SignatureAlgorithm.rsa_1
          ? 1 // rsa_sign
          : undefined;
    const typeRequested =
      certificateType !== undefined &&
      this.dtls.requestedCertificateTypes.includes(certificateType);
    const algorithmRequested =
      !!local &&
      this.dtls.requestedSignatureAlgorithms.some(
        (a) => a.hash === local.hash && a.signature === local.signature,
      );
    if (!typeRequested || !algorithmRequested) {
      throw new HandshakeVerificationError(
        AlertDesc.InsufficientSecurity,
        "CertificateRequest does not allow this client's certificate type / signature algorithm",
      );
    }
  }

  /**
   * RFC 5246 §7.4.9: the server Finished (received in epoch 1) must carry
   * PRF(master_secret, "server finished", Hash(every handshake message up
   * to and including the client Finished)). Throws
   * {@link HandshakeVerificationError}.
   */
  verifyServerFinished(finished: FragmentedHandshake) {
    const done = this.cachedServerMessage(HandshakeType.server_hello_done_14);
    if (
      !this.serverFlightVerified ||
      this.dtls.flight < 5 ||
      !this.cipher.masterSecret ||
      !done ||
      finished.message_seq <= done.message_seq
    ) {
      throw new HandshakeVerificationError(
        AlertDesc.UnexpectedMessage,
        "server Finished before the client flight",
      );
    }
    verifyFinished12(
      this.cipher.remoteVerifyData(
        this.finishedTranscript ?? this.dtls.transcriptBefore(6, 0),
      ),
      Finished.deSerialize(finished.fragment).verifyData,
    );
    log(this.dtls.sessionId, "server finished verified");
  }

  async exec() {
    // A later flight (or close, flight 99) was reached: this flight is never
    // built again; doing so would move the handshake back to flight 5.
    // Test: tests/e2e/self12_stale_waiter_after_connect.test.ts "e2e/self12: a Flight4 handler that wakes after connect does not touch the association" (case: ServerHelloDone waiting for a lost Certificate / ServerKeyExchange)
    if (this.dtls.flight > 5) {
      log(this.dtls.sessionId, "flight5 after flight", this.dtls.flight);
      return;
    }
    if (this.dtls.flight === 5) {
      log(this.dtls.sessionId, "flight5 twice");
      this.resendLastFlight();
      return;
    }
    this.dtls.flight = 5;

    const needCertificate = this.dtls.requestedCertificateTypes.length > 0;
    log(this.dtls.sessionId, "send flight5", needCertificate);

    const messages = [
      needCertificate && this.sendCertificate(),
      this.sendClientKeyExchange(),
      needCertificate &&
        this.hasLocalCertificate &&
        this.sendCertificateVerify(),
      this.sendChangeCipherSpec(),
      this.sendFinished(),
    ].filter((v) => v) as FlightDatagram[];

    this.dtls.lastMessage = messages;
    await this.transmit(messages);
  }

  private sendCertificate() {
    // Empty without a certificate of this client (RFC 5246 §7.4.6).
    const certificate = new Certificate(
      this.hasLocalCertificate ? [Buffer.from(this.cipher.localCert)] : [],
    );

    return this.createPacket([certificate]);
  }

  private sendClientKeyExchange() {
    if (!this.cipher.localKeyPair) throw new Error();

    const clientKeyExchange = new ClientKeyExchange(
      this.cipher.localKeyPair.publicKey,
    );
    const datagram = this.createPacket([clientKeyExchange]);

    const localKeyPair = this.cipher.localKeyPair;
    const remoteKeyPair = this.cipher.remoteKeyPair;

    if (!remoteKeyPair.publicKey) throw new Error("not exist");

    // A ServerKeyExchange public key the curve rejects is an
    // illegal_parameter alert (see deriveKeys of Flight6).
    let preMasterSecret: Buffer;
    try {
      preMasterSecret = prfPreMasterSecret(
        remoteKeyPair.publicKey,
        localKeyPair.privateKey,
        localKeyPair.curve,
      );
    } catch (error) {
      throw new HandshakeVerificationError(
        AlertDesc.IllegalParameter,
        `invalid ServerKeyExchange public key: ${(error as Error).message}`,
      );
    }

    log(
      this.dtls.sessionId,
      "extendedMasterSecret",
      this.dtls.options.extendedMasterSecret,
      this.dtls.remoteExtendedMasterSecret,
    );

    const handshakes = Buffer.concat(
      this.dtls.sortedHandshakeCache.map((v) => v.serialize()),
    );
    this.cipher.masterSecret =
      this.dtls.options.extendedMasterSecret &&
      this.dtls.remoteExtendedMasterSecret
        ? prfExtendedMasterSecret(preMasterSecret, handshakes)
        : prfMasterSecret(
            preMasterSecret,
            this.cipher.localRandom.serialize(),
            this.cipher.remoteRandom.serialize(),
          );

    this.cipher.cipher = createCipher(this.cipher.cipherSuite);
    this.cipher.cipher.init(
      this.cipher.masterSecret,
      this.cipher.remoteRandom.serialize(),
      this.cipher.localRandom.serialize(),
    );
    log(this.dtls.sessionId, "cipher", this.cipher.cipher.summary);

    return datagram;
  }

  private sendCertificateVerify() {
    const cache = Buffer.concat(
      this.dtls.sortedHandshakeCache.map((v) => v.serialize()),
    );
    const signed = this.cipher.signatureData(cache, "sha256");
    const signatureScheme = (() => {
      switch (this.cipher.signatureHashAlgorithm?.signature) {
        case SignatureAlgorithm.ecdsa_3:
          return SignatureScheme.ecdsa_secp256r1_sha256;
        case SignatureAlgorithm.rsa_1:
          return SignatureScheme.rsa_pkcs1_sha256;
      }
    })();
    if (!signatureScheme) throw new Error();
    log(
      this.dtls.sessionId,
      "signatureScheme",
      this.cipher.signatureHashAlgorithm?.signature,
      signatureScheme,
    );

    const certificateVerify = new CertificateVerify(signatureScheme, signed);
    return this.createPacket([certificateVerify]);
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

  /** Finished (epoch 1) is protected with this side's write keys. */
  protected override sealRecord(record: DtlsPlaintext): Buffer {
    if (record.recordLayerHeader.epoch === 0) return record.serialize();
    return this.cipher.encryptPacket(record).serialize();
  }

  private sendFinished() {
    const cache = Buffer.concat(
      this.dtls.sortedHandshakeCache.map((v) => v.serialize()),
    );
    const localVerifyData = this.cipher.verifyData(cache);

    const finish = new Finished(localVerifyData);
    // RFC 6347 §4.1: the epoch-1 record sequence numbers start at 0, so the
    // first send of Finished is record 0 of epoch 1; a retransmission and
    // later records take the following numbers (none is used twice).
    this.dtls.epoch = 1;
    const datagram = this.createPacket([finish]);
    // The server Finished covers exactly what this side hashed for its own
    // Finished plus that Finished: the server flight verified before Flight5
    // (ServerHello .. ServerHelloDone) and this client flight. Frozen here so
    // a message cached later (e.g. a plaintext CertificateRequest injected
    // after Flight5) cannot make the genuine server Finished mismatch.
    this.finishedTranscript = this.dtls.transcriptBefore(
      5,
      finish.messageSeq!,
      true,
    );
    log(this.dtls.sessionId, "finished", this.cipher.cipher.summary);
    return datagram;
  }
}

/**
 * Decode a message of the server's Flight4. A body that does not parse fails
 * with decode_error (sent as a fatal alert), not a silent teardown.
 * Test: tests/e2e/self12_peer_auth_signature.test.ts "a malformed handshake message fails with decode_error (both roles)"
 */
function decodeServerFlightMessage(handshake: FragmentedHandshake) {
  try {
    return (() => {
      switch (handshake.msg_type) {
        case HandshakeType.server_hello_2:
          return ServerHello.deSerialize(handshake.fragment);
        case HandshakeType.certificate_11:
          return decodePeerCertificate(handshake.fragment);
        // ServerKeyExchange is decoded once, in verifyServerFlight: a
        // malformed one fails with decode_error there, and its ECDHE key is
        // adopted only after the signature verified.
        case HandshakeType.certificate_request_13:
          return ServerCertificateRequest.deSerialize(handshake.fragment);
        case HandshakeType.server_hello_done_14:
          return ServerHelloDone.deSerialize(handshake.fragment);
      }
    })();
  } catch (error) {
    if (error instanceof HandshakeVerificationError) throw error;
    throw new HandshakeVerificationError(
      AlertDesc.DecodeError,
      `malformed handshake message ${handshake.msg_type}`,
    );
  }
}

const handlers: {
  [key: number]: (contexts: {
    dtls: DtlsContext;
    cipher: CipherContext;
    srtp: SrtpContext;
  }) => (message: any) => void;
} = {};

handlers[HandshakeType.server_hello_2] =
  ({ cipher, srtp, dtls }) =>
  (message: ServerHello) => {
    log(dtls.sessionId, "serverHello", message.cipherSuite);
    cipher.remoteRandom = DtlsRandom.from(message.random);
    cipher.cipherSuite = message.cipherSuite;
    log(dtls.sessionId, "selected cipherSuite", cipher.cipherSuite);

    if (message.extensions) {
      message.extensions.forEach((extension) => {
        switch (extension.type) {
          case UseSRTP.type:
            {
              const useSrtp = UseSRTP.fromData(extension.data, {
                lenient: !isStandardHandshakeValidation(
                  dtls.options.handshakeValidation,
                ),
              });
              const profile = SrtpContext.findMatchingSRTPProfile(
                useSrtp.profiles as SrtpProfile[],
                dtls.options.srtpProfiles || [],
              );
              log(dtls.sessionId, "selected srtp profile", profile);
              if (profile == undefined) return;
              srtp.srtpProfile = profile;
            }
            break;
          case ExtendedMasterSecret.type:
            dtls.remoteExtendedMasterSecret = true;
            break;
          case RenegotiationIndication.type:
            log(dtls.sessionId, "RenegotiationIndication");
            break;
        }
      });
    }
  };

handlers[HandshakeType.certificate_11] =
  ({ cipher, dtls }) =>
  (message: Certificate) => {
    log(dtls.sessionId, "handshake certificate", message);
    cipher.remoteCertificate = message.certificateList[0];
  };

handlers[HandshakeType.certificate_request_13] =
  ({ dtls }) =>
  (message: ServerCertificateRequest) => {
    log(dtls.sessionId, "certificate_request", message);
    dtls.requestedCertificateTypes = message.certificateTypes;
    dtls.requestedSignatureAlgorithms = message.signatures;
  };

handlers[HandshakeType.server_hello_done_14] =
  ({ dtls }) =>
  (msg) => {
    log(dtls.sessionId, "server_hello_done", msg);
  };
