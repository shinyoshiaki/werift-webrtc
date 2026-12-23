import { nodeSrtpAes } from "./cipher/nodeAes";
import type { SrtpProfile } from "./const";
import { SrtcpContext } from "./context/srtcp";
import { type Config, Session } from "./session";

export class SrtcpSession extends Session<SrtcpContext> {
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
    this.localContext = new SrtcpContext(
      localMasterKey,
      localMasterSalt,
      profile as SrtpProfile,
      nodeSrtpAes,
    );
    this.remoteContext = new SrtcpContext(
      remoteMasterKey,
      remoteMasterSalt,
      profile as SrtpProfile,
      nodeSrtpAes,
    );
  }

  decrypt = (buf: Buffer) => {
    const [decrypted] = this.remoteContext.decryptRTCP(buf);
    return decrypted;
  };

  encrypt(rawRtcp: Buffer) {
    const enc = this.localContext.encryptRTCP(rawRtcp);
    return enc;
  }
}
