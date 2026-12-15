// scriptc --lib facade for the Sans-I/O modules of packages/dtls.
// Wraps class / Buffer based APIs in number and bytes functions for the C ABI.

import { CipherSuite } from "../../../packages/dtls/src/cipher/const.ts";
import { createECDHEECDSAKeyExchange } from "../../../packages/dtls/src/cipher/key-exchange.ts";
import { SessionType } from "../../../packages/dtls/src/cipher/suites/abstract.ts";
import { SrtpContext } from "../../../packages/dtls/src/context/srtp.ts";
import { HandshakeType } from "../../../packages/dtls/src/handshake/const.ts";
import { ExtendedMasterSecret } from "../../../packages/dtls/src/handshake/extensions/extendedMasterSecret.ts";
import { AntiReplayWindow } from "../../../packages/dtls/src/record/antiReplayWindow.ts";
import {
  AlertDesc,
  ContentType,
} from "../../../packages/dtls/src/record/const.ts";

export function keyExchangeSignType(): number {
  return createECDHEECDSAKeyExchange().signType ?? -1;
}

export function matchSrtpProfile(remote: number, local: number): number {
  return SrtpContext.findMatchingSRTPProfile([remote as 1], [local as 1]) ?? 0;
}

/** Accepts the sequence numbers in order and returns how many were new. */
export function antiReplayAccepted(sequenceNumbers: Uint8Array): number {
  const window = new AntiReplayWindow();
  let accepted = 0;
  for (let i = 0; i < sequenceNumbers.length; i++) {
    const seq = sequenceNumbers[i];
    if (window.mayReceive(seq)) {
      window.hasReceived(seq);
      accepted++;
    }
  }
  return accepted;
}

export function protocolConstantsSum(): number {
  return (
    CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256_49195 +
    SessionType.CLIENT +
    HandshakeType.client_hello_1 +
    ExtendedMasterSecret.type +
    ContentType.handshake +
    AlertDesc.HandshakeFailure
  );
}
