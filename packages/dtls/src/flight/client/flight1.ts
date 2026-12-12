import { dtls12CipherSuites } from "../../cipher/dtls12Suites";
import type { CipherContext } from "../../context/cipher";
import type { DtlsContext } from "../../context/dtls";
import type { TransportContext } from "../../context/transport";
import { ClientHello } from "../../handshake/message/client/hello";
import { DtlsRandom } from "../../handshake/random";
import type { Extension } from "../../typings/domain";
import { Flight } from "../flight";

export class Flight1 extends Flight {
  private cipher: CipherContext;

  constructor(udp: TransportContext, dtls: DtlsContext, cipher: CipherContext) {
    super(udp, dtls, 1, 3);
    this.cipher = cipher;
  }

  /**
   * @param extensions Used when `prebuilt` is omitted (classic DTLS 1.2 CH).
   * @param prebuilt Optional dual-negotiation ClientHello already assembled
   *   (e.g. supported_versions + key_share). When set, sent as-is.
   */
  async exec(extensions: Extension[], prebuilt?: ClientHello) {
    if (this.dtls.flight === 1) throw new Error();
    this.dtls.flight = 1;

    const hello =
      prebuilt ??
      new ClientHello(
        { major: 255 - 1, minor: 255 - 2 },
        new DtlsRandom(),
        Buffer.from([]),
        Buffer.from([]),
        [...dtls12CipherSuites(this.dtls.options.cipherSuites)],
        [0], // don't compress
        extensions,
      );
    this.dtls.version = hello.clientVersion;
    this.cipher.localRandom = DtlsRandom.from(hello.random);

    const datagram = this.createPacket([hello]);
    // Test: tests/pbt/helloVerifyRequest/helloVerifyRequestProperty.test.ts "DTLS 1.2 client HelloVerifyRequest judgement (property)"
    if (hello.cookie.length > 0) {
      this.dtls.cookieClientHelloFirstRecordSequence =
        this.dtls.peekNextRecordSequenceNumber(0);
    }
    await this.transmit([datagram]);
  }
}
