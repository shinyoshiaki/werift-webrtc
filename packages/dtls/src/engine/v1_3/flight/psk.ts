import { timingSafeEqual } from "node:crypto";

import { HandshakeType } from "../../../handshake/const";
import {
  EXT_PRE_SHARED_KEY,
  EXT_PSK_KEY_EXCHANGE_MODES,
} from "../../../handshake/extensions/ids";
import {
  OfferedPsks,
  PSK_DHE_KE_MODE,
  parsePskKeyExchangeModes,
  parseSelectedPsk,
} from "../../../handshake/extensions/preSharedKey";
import type { ClientHello } from "../../../handshake/message/client/hello";
import { AlertDesc } from "../../../record/const";
import type { Extension } from "../../../typings/domain";
import { DtlsProtocolError } from "../../../version";
import type { Dtls13Host } from "../host";

/**
 * External PSK handshake (RFC 8446 §4.2.9-§4.2.11, psk_dhe_ke). A connection
 * with `externalPsk` accepts nothing else: every function here throws instead
 * of continuing with a certificate handshake.
 */

/**
 * Binder over `prior` (message_hash + HelloRetryRequest for a second
 * ClientHello) and the ClientHello truncated before its binders list. The
 * handshake header carries the full ClientHello length.
 */
function computeBinder(
  host: Dtls13Host,
  prior: Buffer,
  clientHelloBody: Buffer,
  bindersLength: number,
): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt8(HandshakeType.client_hello_1, 0);
  header.writeUIntBE(clientHelloBody.length, 1, 3);
  const { keySchedule } = host;
  const binderKey = keySchedule.binderKey(
    keySchedule.earlySecret(host.usableExternalPsk().key),
  );
  return keySchedule.binderVerifyData(
    binderKey,
    Buffer.concat([
      prior,
      header,
      clientHelloBody.subarray(0, clientHelloBody.length - bindersLength),
    ]),
  );
}

/** Client: replace the placeholder binder of `hello`'s last extension. */
export function signPskBinder(
  host: Dtls13Host,
  hello: ClientHello,
  prior: Buffer,
): void {
  const last = hello.extensions[hello.extensions.length - 1];
  const psks = OfferedPsks.fromData(last.data);
  psks.binders = [
    computeBinder(host, prior, hello.serialize(), psks.bindersLength),
  ];
  last.data = psks.serializeData();
}

/**
 * Client: the ServerHello must select the one PSK offered.
 * @see tests/pbt/peerAuthRejection/peerAuthRejectionProperty.test.ts "never connects, for the reason of the kind"
 */
export function assertServerSelectedPsk(
  host: Dtls13Host,
  extensions: readonly Extension[],
): void {
  const ext = extensions.find((e) => e.type === EXT_PRE_SHARED_KEY);
  if (!ext) {
    throw new DtlsProtocolError(
      "handshake_failure: the server did not select the external PSK",
      AlertDesc.HandshakeFailure,
    );
  }
  let selected: number;
  try {
    selected = parseSelectedPsk(ext.data);
  } catch (e) {
    throw new DtlsProtocolError(
      `decode_error: ${(e as Error).message}`,
      AlertDesc.DecodeError,
    );
  }
  if (selected !== 0) {
    throw new DtlsProtocolError(
      `illegal_parameter: selected_identity ${selected} was not offered`,
      AlertDesc.IllegalParameter,
    );
  }
  host.pskSelected = true;
}

export interface OfferedPsk {
  psks: OfferedPsks;
  index: number;
}

/**
 * Server: the identity of `externalPsk` in the ClientHello. The binder is
 * checked later by {@link verifyPskBinder}, once the transcript is known.
 * @see tests/pbt/peerAuthRejection/peerAuthRejectionProperty.test.ts "never connects, for the reason of the kind"
 */
export function findOfferedPsk(
  host: Dtls13Host,
  extensions: readonly Extension[],
): OfferedPsk {
  const position = extensions.findIndex((e) => e.type === EXT_PRE_SHARED_KEY);
  if (position < 0) {
    throw new DtlsProtocolError(
      "handshake_failure: ClientHello offers no pre_shared_key",
      AlertDesc.HandshakeFailure,
    );
  }
  if (position !== extensions.length - 1) {
    throw new DtlsProtocolError(
      "illegal_parameter: pre_shared_key is not the last extension",
      AlertDesc.IllegalParameter,
    );
  }
  const modesExt = extensions.find(
    (e) => e.type === EXT_PSK_KEY_EXCHANGE_MODES,
  );
  if (!modesExt) {
    throw new DtlsProtocolError(
      "missing_extension: pre_shared_key without psk_key_exchange_modes",
      AlertDesc.MissingExtension,
    );
  }
  let psks: OfferedPsks;
  let modes: number[];
  try {
    modes = parsePskKeyExchangeModes(modesExt.data);
    psks = OfferedPsks.fromData(extensions[position].data);
  } catch (e) {
    throw new DtlsProtocolError(
      `decode_error: ${(e as Error).message}`,
      AlertDesc.DecodeError,
    );
  }
  if (!modes.includes(PSK_DHE_KE_MODE)) {
    throw new DtlsProtocolError(
      "handshake_failure: the client does not support psk_dhe_ke",
      AlertDesc.HandshakeFailure,
    );
  }
  const expected = host.usableExternalPsk().identity;
  const index = psks.identities.findIndex(({ identity }) =>
    identity.equals(expected),
  );
  if (index < 0) {
    // decrypt_error, as for a wrong binder (RFC 8446 §6.2 allows it)
    throw new DtlsProtocolError(
      "decrypt_error: unknown PSK identity",
      AlertDesc.DecryptError,
    );
  }
  return { psks, index };
}

/**
 * Server: verify the binder of the selected PSK, before anything is sent.
 * @see tests/pbt/peerAuthRejection/peerAuthRejectionProperty.test.ts "never connects, for the reason of the kind"
 */
export function verifyPskBinder(
  host: Dtls13Host,
  { psks, index }: OfferedPsk,
  prior: Buffer,
  clientHelloBody: Buffer,
): void {
  const expected = computeBinder(
    host,
    prior,
    clientHelloBody,
    psks.bindersLength,
  );
  const binder = psks.binders[index];
  if (binder.length !== expected.length || !timingSafeEqual(binder, expected)) {
    throw new DtlsProtocolError(
      "decrypt_error: PSK binder verification failed",
      AlertDesc.DecryptError,
    );
  }
  host.pskSelected = true;
  host.selectedPskIndex = index;
}
