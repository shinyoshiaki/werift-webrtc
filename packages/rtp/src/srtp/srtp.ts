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

  /**
   * Authenticate and decrypt `buf` into a packet: `RtpPacket.deSerialize` of
   * {@link decrypt}, without copying the payload or parsing the header again.
   * The header extensions are views of `buf`.
   */
  decryptPacket(buf: Buffer): RtpPacket {
    const [payload, header] = this.remoteContext.openRtp(buf);
    return new RtpPacket(
      header,
      payload.subarray(0, payload.length - header.paddingSize),
    );
  }

  encrypt(payload: Buffer, header: RtpHeader) {
    return this.localContext.encryptRtp(payload, header);
  }
}
