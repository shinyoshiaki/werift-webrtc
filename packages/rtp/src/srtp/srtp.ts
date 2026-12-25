import { type RtpHeader, RtpPacket } from "../rtp/rtp";
import { nodeSrtpAes } from "./cipher/nodeAes";
import type { SrtpProfile } from "./const";
import { SrtpContext } from "./context/srtp";
import { type Config, Session } from "./session";

export class SrtpSession extends Session<SrtpContext> {
  public config: Config;

  constructor(config: Config) {
    super();
    this.config = config;
    this.start(
      config.keys.localMasterKey,
      config.keys.localMasterSalt,
      config.keys.remoteMasterKey,
      config.keys.remoteMasterSalt,
      config.profile,
    );
  }

  start(
    localMasterKey: Buffer,
    localMasterSalt: Buffer,
    remoteMasterKey: Buffer,
    remoteMasterSalt: Buffer,
    profile: number,
  ) {
    this.localContext = new SrtpContext(
      localMasterKey,
      localMasterSalt,
      profile as SrtpProfile,
      nodeSrtpAes,
    );
    this.remoteContext = new SrtpContext(
      remoteMasterKey,
      remoteMasterSalt,
      profile as SrtpProfile,
      nodeSrtpAes,
    );
  }

  decrypt = (buf: Buffer) => {
    const [decrypted] = this.remoteContext.decryptRtp(buf);
    return decrypted;
  };

  /** @internal Return the authenticated packet without parsing its header twice. */
  decryptPacket(buf: Buffer): RtpPacket {
    const [plain, header] = this.remoteContext.decryptRtp(buf);
    // Extension views initially point into the input datagram. Keep them
    // with the decrypted payload so the caller can reuse the input buffer.
    for (const extension of header.extensions) {
      const offset = extension.payload.byteOffset - buf.byteOffset;
      extension.payload = plain.subarray(
        offset,
        offset + extension.payload.length,
      );
    }
    return new RtpPacket(
      header,
      plain.subarray(header.payloadOffset, plain.length - header.paddingSize),
    );
  }

  encrypt(payload: Buffer, header: RtpHeader) {
    return this.localContext.encryptRtp(payload, header);
  }
}
