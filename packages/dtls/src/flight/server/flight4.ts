import { CurveType, certificateTypes, signatures } from "../../cipher/const";
import type { CipherContext } from "../../context/cipher";
import type { DtlsContext } from "../../context/dtls";
import type { SrtpContext } from "../../context/srtp";
import type { TransportContext } from "../../context/transport";
import { ExtendedMasterSecret } from "../../handshake/extensions/extendedMasterSecret";
import { RenegotiationIndication } from "../../handshake/extensions/renegotiationIndication";
import { UseSRTP } from "../../handshake/extensions/useSrtp";
import { Certificate } from "../../handshake/message/certificate";
import type { ClientHello } from "../../handshake/message/client/hello";
import { ServerCertificateRequest } from "../../handshake/message/server/certificateRequest";
import { ServerHello } from "../../handshake/message/server/hello";
import { ServerHelloDone } from "../../handshake/message/server/helloDone";
import { ServerKeyExchange } from "../../handshake/message/server/keyExchange";
import { DtlsRandom } from "../../handshake/random";
import { debug } from "../../imports/common";
import type { FlightDatagram } from "../../record/builder";
import type { FragmentedHandshake } from "../../record/message/fragment";
import type { Extension } from "../../typings/domain";
import {
  DtlsVersion,
  normalizeProtocolVersions,
  supportsVersion,
} from "../../version";
import { Flight } from "../flight";

const log = debug("werift-dtls : packages/dtls/flight/server/flight4.ts : log");

export class Flight4 extends Flight {
  private cipher: CipherContext;
  private srtp: SrtpContext;

  constructor(
    udp: TransportContext,
    dtls: DtlsContext,
    cipher: CipherContext,
    srtp: SrtpContext,
  ) {
    super(udp, dtls, 4, 6);
    this.cipher = cipher;
    this.srtp = srtp;
  }

  async exec(
    handshake: FragmentedHandshake,
    clientHello: ClientHello,
    certificateRequest: boolean = false,
  ) {
    // A later flight (or close, flight 99) was reached: never rebuild
    // Flight4 (new server random / ECDHE) for a late duplicate ClientHello.
    if (this.dtls.flight > 4) {
      log(this.dtls.sessionId, "flight4 after flight", this.dtls.flight);
      return;
    }
    if (this.dtls.flight === 4) {
      log(this.dtls.sessionId, "flight4 twice");
      this.resendLastFlight();
      return;
    }
    // The cookie-authenticated ClientHello is the one the handshake proceeds
    // with, so its random must be used as client_random for the
    // ServerKeyExchange signature and key derivation. Some peers send a
    // different random than in the initial cookie-less ClientHello.
    this.cipher.remoteRandom = DtlsRandom.from(clientHello.random);
    this.dtls.flight = 4;
    // ServerHello message_seq corresponds to the final cookie-validated
    // ClientHello (CH1=0 → HVR=0; CH2=1 → SH=1; re-challenge CH3=2 → SH=2).
    this.dtls.sequenceNumber = handshake.message_seq;
    this.dtls.bufferHandshakeCache([handshake], false, 4);

    const messages = [
      this.sendServerHello(),
      this.sendCertificate(),
      this.sendServerKeyExchange(),
      certificateRequest && this.sendCertificateRequest(),
      this.sendServerHelloDone(),
    ].filter((v) => v) as FlightDatagram[];

    this.dtls.lastMessage = messages;
    await this.transmit(messages);
  }

  private sendServerHello() {
    // todo fix; should use socket.extensions
    const extensions: Extension[] = [];
    if (this.srtp.srtpProfile) {
      // mki is payload-only (RFC 5764); empty Buffer → wire mki_len=0.
      // Do not pass Buffer.from([0x00]) — that is a 1-byte MKI, not "empty".
      extensions.push(
        UseSRTP.create([this.srtp.srtpProfile], Buffer.alloc(0)).extension,
      );
    }
    if (this.dtls.options.extendedMasterSecret) {
      extensions.push({
        type: ExtendedMasterSecret.type,
        data: Buffer.alloc(0),
      });
    }
    const renegotiationIndication = RenegotiationIndication.createEmpty();
    extensions.push(renegotiationIndication.extension);

    // RFC 8446 §4.1.3 / RFC 9147: a TLS 1.3-capable server that negotiates
    // TLS 1.2 (this flight) MUST place DOWNGRD\x01 in ServerHello.Random[24..31].
    // Dual [V1_3, V1_2] servers always set this when on the 1.2 flight path.
    const versions = normalizeProtocolVersions(
      this.dtls.options.protocolVersions,
    );
    if (supportsVersion(versions, DtlsVersion.V1_3)) {
      this.cipher.localRandom.applyTls12DowngradeSentinel();
    }

    const serverHello = new ServerHello(
      this.dtls.version,
      this.cipher.localRandom,
      Buffer.from([0x00]),
      this.cipher.cipherSuite,
      0, // do not compression
      extensions,
    );
    return this.createPacket([serverHello]);
  }

  // 7.4.2 Server Certificate
  private sendCertificate() {
    const certificate = new Certificate([Buffer.from(this.cipher.localCert)]);

    return this.createPacket([certificate]);
  }

  private sendServerKeyExchange() {
    const signature = this.cipher.generateKeySignature("sha256");
    const signed = this.cipher.signedSignatureHash;
    if (!signed) throw new Error("not exist");

    const keyExchange = new ServerKeyExchange(
      CurveType.named_curve_3,
      this.cipher.namedCurve,
      this.cipher.localKeyPair.publicKey.length,
      this.cipher.localKeyPair.publicKey,
      signed.hash,
      signed.signature,
      signature.length,
      signature,
    );

    return this.createPacket([keyExchange]);
  }

  // 7.4.4.  Certificate Request
  private sendCertificateRequest() {
    const handshake = new ServerCertificateRequest(
      certificateTypes,
      signatures,
      [],
    );
    log(this.dtls.sessionId, "sendCertificateRequest", handshake);
    return this.createPacket([handshake]);
  }

  private sendServerHelloDone() {
    const handshake = new ServerHelloDone();

    return this.createPacket([handshake]);
  }
}
