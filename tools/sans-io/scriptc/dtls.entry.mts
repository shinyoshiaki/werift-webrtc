// scriptc --lib facade for the Sans-I/O modules of packages/dtls.
// Wraps class / Buffer based APIs in number and bytes functions for the C ABI.

import {
  classifyAlert,
  createAlertRecord,
  DtlsAlertError,
} from "../../../packages/dtls/src/alert.ts";
import {
  CipherSuite,
  CurveType,
  certificateTypes,
  HashAlgorithm,
  HybridNamedGroup,
  MAX_PEER_RSA_KEY_BITS,
  NamedCurveAlgorithm,
  NamedCurveAlgorithmList,
  SignatureAlgorithm,
  SignatureScheme,
  signatures,
  TLS13_CIPHER_SUITES,
} from "../../../packages/dtls/src/cipher/const.ts";
import {
  assertDtls12CipherSuitesOption,
  Dtls12CipherSuiteSignature,
  dtls12CipherSuites,
  dtls12ServerCipherSuitePreference,
} from "../../../packages/dtls/src/cipher/dtls12Suites.ts";
import {
  createECDHEECDSAKeyExchange,
  createECDHEPSKKeyExchange,
  createECDHERSAKeyExchange,
  createPSKKeyExchange,
  createRSAKeyExchange,
} from "../../../packages/dtls/src/cipher/key-exchange.ts";
import {
  exportKeyingMaterial,
  prfEncryptionKeys,
  prfExtendedMasterSecret,
  prfMasterSecret,
  prfVerifyDataClient,
  prfVerifyDataServer,
} from "../../../packages/dtls/src/cipher/prf.ts";
import { SessionType } from "../../../packages/dtls/src/cipher/suites/abstract.ts";
import NullCipher from "../../../packages/dtls/src/cipher/suites/null.ts";
import {
  DTLS13_LABEL_PREFIX,
  hkdfExpandLabel,
  hkdfExpandLabelManual,
  TLS13_LABEL_PREFIX,
} from "../../../packages/dtls/src/cipher/tls13/hkdf.ts";
import {
  Dtls13KeySchedule,
  defaultKeySchedule,
} from "../../../packages/dtls/src/cipher/tls13/keySchedule.ts";
import { pHash } from "../../../packages/dtls/src/cipher/utils.ts";
import { SrtpContext } from "../../../packages/dtls/src/context/srtp.ts";
import { Epoch0RecordSequence } from "../../../packages/dtls/src/engine/v1_3/epoch0-record-sequence.ts";
import { HandshakeTranscript } from "../../../packages/dtls/src/engine/v1_3/transcript.ts";
import {
  ACK_ENCRYPTED_OVERHEAD,
  ACK_PLAINTEXT_OVERHEAD,
  ACK_RECORD_NUMBER_BYTES,
  ANTI_AMPLIFICATION_FACTOR,
  AUTHENTICATED_FRAGMENT_TTL_MS,
  DTLS13_REASSEMBLER_OPTIONS,
  EARLY_APP_DATA_RETENTION_MS,
  EARLY_DATA_LIMITS,
  EPOCH_KEY_TTL_MS,
  EPOCH_PRUNE_INTERVAL_MS,
  FRAGMENT_TTL_MS,
  HRR_RANDOM,
  MAX_ACCEPTED_HS_RECORDS,
  MAX_ACK_RECORD_NUMBERS,
  MAX_FRAGMENT_BUFFER_BYTES,
  MAX_FRAGMENT_BUFFER_MESSAGES,
  MAX_FRAGMENT_RANGES_PER_MESSAGE,
  MAX_FRAGMENT_SOURCES_PER_MESSAGE,
  MAX_HS_MESSAGE_BYTES,
  MAX_PRE_COOKIE_ATTEMPTS,
  MAX_RETAINED_APP_EPOCHS,
  PRE_COOKIE_ATTEMPT_TTL_MS,
  resolveMaxEarlyAppDataBytes,
  resolveMaxEarlyAppDataRecords,
} from "../../../packages/dtls/src/engine/v1_3/types.ts";
import { HandshakeType } from "../../../packages/dtls/src/handshake/const.ts";
import {
  CookieExtension,
  cookieBinding,
  mintAddressCookie,
  mintCookie,
  mintDtls12HelloVerifyCookie,
  normalizeDtls12ClientHelloForCookie,
  peerKeyFromAddr,
  verifyAddressCookie,
  verifyCookie,
  verifyDtls12HelloVerifyCookie,
} from "../../../packages/dtls/src/handshake/extensions/cookie.ts";
import { EllipticCurves } from "../../../packages/dtls/src/handshake/extensions/ellipticCurves.ts";
import { ExtendedMasterSecret } from "../../../packages/dtls/src/handshake/extensions/extendedMasterSecret.ts";
import {
  EXT_EARLY_DATA,
  EXT_PADDING,
  EXT_PRE_SHARED_KEY,
  EXT_PSK_KEY_EXCHANGE_MODES,
} from "../../../packages/dtls/src/handshake/extensions/ids.ts";
import {
  OfferedPsks,
  PSK_BINDER_LENGTH,
  PSK_DHE_KE_MODE,
  parsePskKeyExchangeModes,
  parseSelectedPsk,
  pskKeyExchangeModesExtension,
  selectedPskExtension,
} from "../../../packages/dtls/src/handshake/extensions/preSharedKey.ts";
import { RenegotiationIndication } from "../../../packages/dtls/src/handshake/extensions/renegotiationIndication.ts";
import { Signature } from "../../../packages/dtls/src/handshake/extensions/signature.ts";
import { SignatureAlgorithms } from "../../../packages/dtls/src/handshake/extensions/signatureAlgorithms.ts";
import { SupportedVersions } from "../../../packages/dtls/src/handshake/extensions/supportedVersions.ts";
import { assertUniqueExtensions } from "../../../packages/dtls/src/handshake/extensions/unique.ts";
import { UseSRTP } from "../../../packages/dtls/src/handshake/extensions/useSrtp.ts";
import { Alert } from "../../../packages/dtls/src/handshake/message/alert.ts";
import { Certificate } from "../../../packages/dtls/src/handshake/message/certificate.ts";
import { ChangeCipherSpec } from "../../../packages/dtls/src/handshake/message/changeCipherSpec.ts";
import { CertificateVerify } from "../../../packages/dtls/src/handshake/message/client/certificateVerify.ts";
import { ClientHello } from "../../../packages/dtls/src/handshake/message/client/hello.ts";
import { ClientKeyExchange } from "../../../packages/dtls/src/handshake/message/client/keyExchange.ts";
import { Finished } from "../../../packages/dtls/src/handshake/message/finished.ts";
import { ServerCertificateRequest } from "../../../packages/dtls/src/handshake/message/server/certificateRequest.ts";
import { ServerHello } from "../../../packages/dtls/src/handshake/message/server/hello.ts";
import { ServerHelloDone } from "../../../packages/dtls/src/handshake/message/server/helloDone.ts";
import { ServerHelloVerifyRequest } from "../../../packages/dtls/src/handshake/message/server/helloVerifyRequest.ts";
import { ServerKeyExchange } from "../../../packages/dtls/src/handshake/message/server/keyExchange.ts";
import {
  DtlsAck,
  recordsFullyAcked,
  remainingAfterAck,
} from "../../../packages/dtls/src/handshake/message/tls13/ack.ts";
import { Certificate13 } from "../../../packages/dtls/src/handshake/message/tls13/certificate.ts";
import { CertificateRequest13 } from "../../../packages/dtls/src/handshake/message/tls13/certificateRequest.ts";
import {
  buildCertificateVerifyContent,
  CertificateVerify13,
} from "../../../packages/dtls/src/handshake/message/tls13/certificateVerify.ts";
import { EncryptedExtensions } from "../../../packages/dtls/src/handshake/message/tls13/encryptedExtensions.ts";
import { KeyUpdate } from "../../../packages/dtls/src/handshake/message/tls13/keyUpdate.ts";
import { NewSessionTicket } from "../../../packages/dtls/src/handshake/message/tls13/newSessionTicket.ts";
import { DtlsRandom } from "../../../packages/dtls/src/handshake/random.ts";
import { isStandardHandshakeValidation } from "../../../packages/dtls/src/handshake/validation.ts";
import {
  divide,
  dumpBuffer,
  enumerate,
} from "../../../packages/dtls/src/helper.ts";
import { crc32 } from "../../../packages/dtls/src/imports/commonSansIo.ts";
import {
  associationHasPeerAuth,
  normalizeLoopbackHost,
  normalizePeerTuple,
  resolveAddressCookiePeerKey,
  resolvePeerIdentityMode,
} from "../../../packages/dtls/src/peer.ts";
import { AntiReplayWindow } from "../../../packages/dtls/src/record/antiReplayWindow.ts";
import {
  assertDtls12Mtu,
  createFragments,
  createPlaintext,
  DTLS12_DEFAULT_DATAGRAM_SIZE,
  DTLS12_MIN_DATAGRAM_SIZE,
  DTLS12_RECORD_EXPANSION,
  dtls12DatagramSize,
  dtls12MaxFragmentLength,
  packDatagrams,
  serializeFlightRecords,
  UDP_MAX_PAYLOAD,
} from "../../../packages/dtls/src/record/builder.ts";
import {
  AlertDesc,
  AlertLevel,
  alertDescName,
  ContentType,
} from "../../../packages/dtls/src/record/const.ts";
import { FragmentedHandshake } from "../../../packages/dtls/src/record/message/fragment.ts";
import { MACHeader } from "../../../packages/dtls/src/record/message/header.ts";
import { DtlsPlaintext } from "../../../packages/dtls/src/record/message/plaintext.ts";
import { HandshakeReassembler } from "../../../packages/dtls/src/record/message/reassembler.ts";
import {
  parsePacket,
  parsePlainText,
} from "../../../packages/dtls/src/record/receive.ts";
import {
  parseUnifiedHeader,
  serializeUnifiedHeader,
} from "../../../packages/dtls/src/record/v1_3/header.ts";
import { computeDtlsRtoMs } from "../../../packages/dtls/src/retransmission.ts";
import type { Handshake } from "../../../packages/dtls/src/typings/domain.ts";
import { encodeBuffer } from "../../../packages/dtls/src/util/binary.ts";
import {
  DtlsVersion,
  DtlsVersionSelected,
  dtlsVersionToWire,
  hasTlsDowngradeSentinel,
  normalizeProtocolVersions,
  numberToWireVersion,
  ProtocolVersionError,
  peerVersionsFromSupportedVersionsWire,
  protocolVersionsToWire,
  selectVersion,
  supportsVersion,
  WireVersion,
  wireToDtlsVersion,
  wireVersionToNumber,
} from "../../../packages/dtls/src/version.ts";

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

export function alertRoundTrip(data: Uint8Array): Uint8Array {
  return Alert.deSerialize(Buffer.from(data)).serialize();
}

/** deSerialize -> serialize of the handshake message body for `msgType`. */
export function handshakeRoundTrip(
  msgType: number,
  data: Uint8Array,
): Uint8Array {
  const buf = Buffer.from(data);
  switch (msgType) {
    case HandshakeType.client_hello_1:
      return ClientHello.deSerialize(buf).serialize();
    case HandshakeType.server_hello_2:
      return ServerHello.deSerialize(buf).serialize();
    case HandshakeType.hello_verify_request_3:
      return ServerHelloVerifyRequest.deSerialize(buf).serialize();
    case HandshakeType.certificate_11:
      return Certificate.deSerialize(buf).serialize();
    case HandshakeType.server_key_exchange_12:
      return ServerKeyExchange.deSerialize(buf).serialize();
    case HandshakeType.certificate_request_13:
      return ServerCertificateRequest.deSerialize(buf).serialize();
    case HandshakeType.certificate_verify_15:
      return CertificateVerify.deSerialize(buf).serialize();
    case HandshakeType.client_key_exchange_16:
      return ClientKeyExchange.deSerialize(buf).serialize();
    case HandshakeType.finished_20:
      return Finished.deSerialize(buf).serialize();
    default:
      return Buffer.alloc(0);
  }
}

/** Wraps a Finished body into a handshake fragment and serializes it. */
export function finishedFragment(verifyData: Uint8Array): Uint8Array {
  return new Finished(Buffer.from(verifyData)).toFragment().serialize();
}

export function changeCipherSpecRoundTrip(data: Uint8Array): Uint8Array {
  return ChangeCipherSpec.deSerialize(Buffer.from(data)).serialize();
}

export function fragmentRoundTrip(data: Uint8Array): Uint8Array {
  return FragmentedHandshake.deSerialize(Buffer.from(data)).serialize();
}

/** Hex dump of the fragment body as reported by `FragmentedHandshake.summary`. */
export function fragmentSummary(data: Uint8Array): string {
  const value = FragmentedHandshake.deSerialize(Buffer.from(data)).summary
    .fragment;
  return typeof value === "string" ? value : "";
}

export function plaintextRoundTrip(data: Uint8Array): Uint8Array {
  return DtlsPlaintext.deSerialize(Buffer.from(data)).serialize();
}

export function plaintextMacHeader(data: Uint8Array): Uint8Array {
  return DtlsPlaintext.deSerialize(Buffer.from(data)).computeMACHeader();
}

export function macHeaderRoundTrip(data: Uint8Array): Uint8Array {
  const header = MACHeader.deSerialize(Buffer.from(data));
  return encodeBuffer(header, MACHeader.spec);
}

export function dtlsRandomRoundTrip(data: Uint8Array): Uint8Array {
  return DtlsRandom.deSerialize(Buffer.from(data)).serialize();
}

/** Serialized size of a fresh random (clock + randomBytes). */
export function newDtlsRandomLength(): number {
  return new DtlsRandom().serialize().length;
}

export function hexDump(data: Uint8Array): string {
  return dumpBuffer(Buffer.from(data));
}

/** Text after the first `separator`, plus the number of enumerated parts. */
export function divideTail(text: string, separator: string): string {
  const [, tail] = divide(text, separator);
  return `${tail}:${enumerate(text.split(separator)).length}`;
}

export function crc32Of(data: Uint8Array): number {
  return crc32(Buffer.from(data));
}

export function serverHelloDoneRoundTrip(data: Uint8Array): Uint8Array {
  return ServerHelloDone.deSerialize(Buffer.from(data))
    .toFragment()
    .serialize();
}

/** NullCipher encrypts then decrypts (both passthrough). */
export function nullCipherRoundTrip(data: Uint8Array): Uint8Array {
  const cipher = new NullCipher();
  return cipher.decrypt(
    undefined,
    cipher.encrypt(undefined, Buffer.from(data)),
  );
}

/** deSerialize -> serialize of a hello extension (type + length + data). */
export function extensionRoundTrip(type: number, data: Uint8Array): Uint8Array {
  const buf = Buffer.from(data);
  switch (type) {
    case EllipticCurves.type:
      return EllipticCurves.deSerialize(buf).serialize();
    case RenegotiationIndication.type:
      return RenegotiationIndication.deSerialize(buf).serialize();
    case Signature.type:
      return Signature.deSerialize(buf).serialize();
    case UseSRTP.type:
      return UseSRTP.deSerialize(buf).serialize();
    default:
      return Buffer.alloc(0);
  }
}

/** use_srtp extension body offering one protection profile. */
export function useSrtpExtension(profile: number, mki: Uint8Array): Uint8Array {
  return UseSRTP.create([profile], Buffer.from(mki)).extension.data;
}

export function ellipticCurvesExtension(curve: number): Uint8Array {
  return new EllipticCurves({ data: [curve] }).extension.data;
}

/** True when a ServerHello.random ends with a TLS 1.3 downgrade sentinel. */
export function downgradeSentinelPresent(random: Uint8Array): boolean {
  return hasTlsDowngradeSentinel(Buffer.from(random));
}

/** DTLS version name of a wire version ("" when unknown). */
export function dtlsVersionName(wire: number): string {
  return wireToDtlsVersion(wire) ?? "";
}

export function encryptedExtensionsRoundTrip(data: Uint8Array): Uint8Array {
  return EncryptedExtensions.deSerialize(Buffer.from(data)).serialize();
}

export function keyUpdateRoundTrip(data: Uint8Array): Uint8Array {
  return KeyUpdate.deSerialize(Buffer.from(data)).serialize();
}

export function newSessionTicketRoundTrip(data: Uint8Array): Uint8Array {
  return NewSessionTicket.deSerialize(Buffer.from(data)).serialize();
}

export function reassemblerPartialSize(data: Uint8Array): number {
  const reassembler = new HandshakeReassembler();
  const body = Buffer.from(data);
  if (body.length === 0) return reassembler.size;
  reassembler.add(
    new FragmentedHandshake(
      HandshakeType.client_hello_1,
      body.length + 1,
      0,
      0,
      body.length,
      body,
    ),
  );
  return reassembler.size;
}

export function dtls12SuiteCount(): number {
  assertDtls12CipherSuitesOption(undefined);
  return dtls12CipherSuites(undefined).length;
}

export function epoch0SequencePeek(): number {
  const sequence = new Epoch0RecordSequence();
  sequence.next();
  return sequence.peekNext();
}

export function extensionIdsSum(): number {
  return (
    EXT_PADDING +
    EXT_EARLY_DATA +
    EXT_PRE_SHARED_KEY +
    EXT_PSK_KEY_EXCHANGE_MODES
  );
}

export function signatureAlgorithmsLength(): number {
  return SignatureAlgorithms.create().serializeData().length;
}

export function supportedVersionsClientLength(): number {
  return SupportedVersions.forClient([1, 2]).serializeClientData().length;
}

export function uniqueExtensionsAccepted(): boolean {
  assertUniqueExtensions([], "facade");
  return true;
}

export function dtlsAckRoundTrip(data: Uint8Array): Uint8Array {
  return DtlsAck.deSerialize(Buffer.from(data)).serialize();
}

export function certificate13Empty(): Uint8Array {
  return Certificate13.createEmpty().serialize();
}

export function certificateRequest13Empty(): Uint8Array {
  return CertificateRequest13.create().serialize();
}

export function certificateVerify13Empty(): Uint8Array {
  return CertificateVerify13.createEmpty().serialize();
}

export function standardHandshakeValidationSelected(): boolean {
  return isStandardHandshakeValidation(undefined);
}

export function peerIdentityModeName(): string {
  return resolvePeerIdentityMode({});
}

export function normalizedLoopback(host: string): string {
  return normalizeLoopbackHost(host);
}

export function unifiedHeaderRoundTrip(
  epoch: number,
  sequenceNumber: number,
  ciphertextLength: number,
): Uint8Array {
  return parseUnifiedHeader(
    serializeUnifiedHeader(epoch, sequenceNumber, ciphertextLength),
  ).serialized;
}

export function dtlsRtoMs(rttMs: number, retransmitCount: number): number {
  return computeDtlsRtoMs({
    rttMs,
    retransmitCount,
    useSrtpProfile: false,
  });
}

/**
 * DTLS 1.3 traffic secrets for a ClientHello / ServerHello pair: which 1
 * client handshake, 2 server handshake, 3 client application, 4 server
 * application; 5 + n is the AES key of secret n (n = 1..4); otherwise the
 * transcript hash.
 */
export function dtls13Secret(
  sharedSecret: Uint8Array,
  clientHello: Uint8Array,
  serverHello: Uint8Array,
  which: number,
): Uint8Array {
  const transcript = new HandshakeTranscript();
  transcript.add(1, Buffer.from(clientHello));
  transcript.add(2, Buffer.from(serverHello));
  const schedule = new Dtls13KeySchedule();
  const handshake = schedule.deriveHandshakeSecrets(
    Buffer.from(sharedSecret),
    transcript.bytes,
  );
  const application = schedule.deriveApplicationSecrets(
    handshake.handshakeSecret,
    transcript.clone().bytes,
  );
  switch (which) {
    case 1:
      return handshake.clientHandshakeTrafficSecret;
    case 2:
      return handshake.serverHandshakeTrafficSecret;
    case 3:
      return application.clientApplicationTrafficSecret;
    case 4:
      return application.serverApplicationTrafficSecret;
    case 6:
      return schedule.trafficKeys(handshake.clientHandshakeTrafficSecret).key;
    case 7:
      return schedule.trafficKeys(handshake.serverHandshakeTrafficSecret).key;
    case 8:
      return schedule.trafficKeys(application.clientApplicationTrafficSecret)
        .key;
    case 9:
      return schedule.trafficKeys(application.serverApplicationTrafficSecret)
        .key;
    default:
      return transcript.hash;
  }
}

/** HKDF-Expand-Label with the DTLS 1.3 label prefix. */
export function dtls13HkdfExpandLabel(
  secret: Uint8Array,
  label: string,
  context: Uint8Array,
  length: number,
): Uint8Array {
  return hkdfExpandLabel(
    Buffer.from(secret),
    label,
    Buffer.from(context),
    length,
    DTLS13_LABEL_PREFIX,
  );
}

/** Mints a DTLS 1.2 HelloVerifyRequest cookie at `mintSec` and verifies it at `nowSec`. */
export function dtls12HelloVerifyCookieValid(
  secret: Uint8Array,
  peerKey: string,
  clientHelloBody: Uint8Array,
  mintSec: number,
  nowSec: number,
): boolean {
  const body = Buffer.from(clientHelloBody);
  const cookie = mintDtls12HelloVerifyCookie(
    Buffer.from(secret),
    peerKey,
    body,
    {
      nowSec: mintSec,
    },
  );
  return verifyDtls12HelloVerifyCookie(
    Buffer.from(secret),
    cookie,
    peerKey,
    body,
    {
      nowSec,
    },
  );
}

/** ClientHello body an external HelloVerifyRequest listener binds its cookie to. */
export function dtls12ClientHelloForCookie(
  clientHelloBody: Uint8Array,
): Uint8Array {
  return normalizeDtls12ClientHelloForCookie(Buffer.from(clientHelloBody));
}

/**
 * Mints a stateless address cookie (HRR `selectedGroup`, -1 for none) at
 * `mintSec` and returns the group it carries when it verifies at `nowSec`
 * (0 without a group, -1 when it does not verify).
 */
export function dtls13AddressCookieGroup(
  secret: Uint8Array,
  peerKey: string,
  clientHelloBody: Uint8Array,
  selectedGroup: number,
  mintSec: number,
  nowSec: number,
): number {
  const cookie = mintAddressCookie(
    Buffer.from(secret),
    peerKey,
    Buffer.from(clientHelloBody),
    selectedGroup < 0
      ? { nowSec: mintSec }
      : { selectedGroup, nowSec: mintSec },
  );
  const extension = CookieExtension.fromData(
    new CookieExtension(cookie).serializeData(),
  );
  const payload = verifyAddressCookie(
    Buffer.from(secret),
    extension.cookie,
    peerKey,
    {
      nowSec,
    },
  );
  if (!payload) return -1;
  return payload.selectedGroup ?? 0;
}

/** The simple MAC cookie bound to peer and ClientHello verifies. */
export function dtlsMacCookieValid(
  secret: Uint8Array,
  peerKey: string,
  clientHelloBody: Uint8Array,
): boolean {
  const binding = cookieBinding(peerKey, Buffer.from(clientHelloBody));
  return verifyCookie(
    Buffer.from(secret),
    mintCookie(Buffer.from(secret), binding),
    binding,
  );
}

/**
 * DTLS 1.2 key derivation (RFC 5246 §8.1, RFC 7627): master secret (extended
 * when `extended`), then `which` 1 client / 2 server verify_data, 3 the client
 * write key of a 16-byte key / 4-byte IV block, 4 SRTP keying material
 * (RFC 5764, 60 bytes); otherwise the master secret.
 */
export function dtls12Prf(
  preMasterSecret: Uint8Array,
  clientRandom: Uint8Array,
  serverRandom: Uint8Array,
  handshakes: Uint8Array,
  extended: boolean,
  which: number,
): Uint8Array {
  const client = Buffer.from(clientRandom);
  const server = Buffer.from(serverRandom);
  const messages = Buffer.from(handshakes);
  const master = extended
    ? prfExtendedMasterSecret(Buffer.from(preMasterSecret), messages)
    : prfMasterSecret(Buffer.from(preMasterSecret), client, server);
  switch (which) {
    case 1:
      return prfVerifyDataClient(master, messages);
    case 2:
      return prfVerifyDataServer(master, messages);
    case 3:
      return prfEncryptionKeys(master, client, server, 16, 4, 12)
        .clientWriteKey;
    case 4:
      return exportKeyingMaterial(
        "EXTRACTOR-dtls_srtp",
        60,
        master,
        client,
        server,
        true,
      );
    default:
      return master;
  }
}

/** P_SHA256 expansion of the legacy cipher helper (`cipher/utils.ts`). */
export function dtlsPHashSha256(
  length: number,
  secret: Uint8Array,
  seed: Uint8Array,
): Uint8Array {
  return pHash(length, "sha256", Buffer.from(secret), Buffer.from(seed));
}

/** DTLS 1.3 early-app-data record cap (negative or NaN = option unset, the default; 0 is rejected). */
export function dtls13MaxEarlyAppDataRecords(value: number): number {
  return resolveMaxEarlyAppDataRecords(value >= 0 ? value : undefined);
}

/** DTLS 1.3 early-app-data byte cap (negative or NaN = option unset, the default; 0 is rejected). */
export function dtls13MaxEarlyAppDataBytes(value: number): number {
  return resolveMaxEarlyAppDataBytes(value >= 0 ? value : undefined);
}

/** ServerHello.random that marks a HelloRetryRequest (RFC 8446 §4.1.3). */
export function dtls13HrrRandom(): Uint8Array {
  return Buffer.from(HRR_RANDOM);
}

/** References the DTLS cipher suite and signature constants. */
export function dtlsCipherConstSum(): number {
  return (
    SignatureAlgorithm.rsa_1 +
    HashAlgorithm.sha256_4 +
    TLS13_CIPHER_SUITES.length +
    NamedCurveAlgorithm.x25519_29 +
    NamedCurveAlgorithmList.length +
    HybridNamedGroup.X25519MLKEM768 +
    CurveType.named_curve_3 +
    SignatureScheme.rsa_pkcs1_sha256 +
    certificateTypes.length +
    signatures.length +
    MAX_PEER_RSA_KEY_BITS
  );
}

/** Counts the DTLS 1.2 signature map and preference entries. */
export function dtls12SignatureData(): number {
  return (
    Object.keys(Dtls12CipherSuiteSignature).length +
    dtls12ServerCipherSuitePreference(SignatureAlgorithm.rsa_1).length
  );
}

/** Sums the ids of the RSA / ECDHE_RSA / PSK / ECDHE_PSK key exchange factories. */
export function keyExchangeFactoriesSum(): number {
  return (
    createRSAKeyExchange().id +
    createECDHERSAKeyExchange().id +
    createPSKKeyExchange().id +
    createECDHEPSKKeyExchange().id
  );
}

/** Exercises the manual HKDF-Expand-Label helper and the TLS 1.3 label prefix. */
export function dtls13LabelHelpers(): number {
  return (
    TLS13_LABEL_PREFIX.length +
    hkdfExpandLabelManual(Buffer.alloc(32), "test", Buffer.alloc(0), 16).length
  );
}

/** Derives an early secret through the default key schedule. */
export function dtls13DefaultScheduleEarlySecret(): Uint8Array {
  return defaultKeySchedule.earlySecret();
}

/** References the DTLS 1.3 engine bounds and retention constants. */
export function dtls13BoundsSum(): number {
  return (
    ANTI_AMPLIFICATION_FACTOR +
    MAX_PRE_COOKIE_ATTEMPTS +
    PRE_COOKIE_ATTEMPT_TTL_MS +
    MAX_HS_MESSAGE_BYTES +
    MAX_FRAGMENT_BUFFER_MESSAGES +
    MAX_FRAGMENT_BUFFER_BYTES +
    MAX_FRAGMENT_RANGES_PER_MESSAGE +
    MAX_FRAGMENT_SOURCES_PER_MESSAGE +
    FRAGMENT_TTL_MS +
    AUTHENTICATED_FRAGMENT_TTL_MS +
    DTLS13_REASSEMBLER_OPTIONS.maxMessageLength +
    DTLS13_REASSEMBLER_OPTIONS.maxEntries +
    DTLS13_REASSEMBLER_OPTIONS.maxBufferedBytes +
    DTLS13_REASSEMBLER_OPTIONS.maxRangesPerMessage +
    DTLS13_REASSEMBLER_OPTIONS.maxSourcesPerMessage +
    DTLS13_REASSEMBLER_OPTIONS.entryLifetimeMs +
    MAX_RETAINED_APP_EPOCHS +
    EPOCH_KEY_TTL_MS +
    EPOCH_PRUNE_INTERVAL_MS +
    MAX_ACK_RECORD_NUMBERS +
    MAX_ACCEPTED_HS_RECORDS +
    ACK_ENCRYPTED_OVERHEAD +
    ACK_PLAINTEXT_OVERHEAD +
    ACK_RECORD_NUMBER_BYTES +
    EARLY_APP_DATA_RETENTION_MS +
    EARLY_DATA_LIMITS.maxRecords +
    EARLY_DATA_LIMITS.maxBytes +
    EARLY_DATA_LIMITS.retentionMs
  );
}

/** Normalized peer key string for an address-cookie helper. */
export function dtlsPeerKey(addr: string): string {
  return peerKeyFromAddr(addr);
}

/** Count of pending records left after the ACK and whether all were acknowledged. */
export function dtlsAckResult(
  pendingEpoch: number,
  ackedEpoch: number,
): number {
  const pending = [{ epoch: pendingEpoch, sequenceNumber: 1 }];
  const acked = [{ epoch: ackedEpoch, sequenceNumber: 1 }];
  return (
    remainingAfterAck(pending, acked).length +
    (recordsFullyAcked(pending, acked) ? 1 : 0)
  );
}

/** Length of a CertificateVerify signature content block. */
export function dtlsCertificateVerifyContentLength(
  isServer: boolean,
  transcriptHash: Uint8Array,
): number {
  return buildCertificateVerifyContent(isServer, Buffer.from(transcriptHash))
    .length;
}

/** Sum of a normalized peer tuple length, peer-key length and auth flag. */
export function dtlsPeerHelpers(
  identityMode: string,
  sourcePeerKey: string,
  associatedPeerKey: string,
): number {
  const tuple = normalizePeerTuple([sourcePeerKey, 1]);
  const key = resolveAddressCookiePeerKey(
    identityMode === "authenticated-single-peer"
      ? "authenticated-single-peer"
      : identityMode === "unpinned"
        ? "unpinned"
        : "datagram-address",
    sourcePeerKey === "" ? undefined : sourcePeerKey,
    associatedPeerKey,
  );
  return (
    tuple[0].length +
    key.length +
    (associationHasPeerAuth({
      hasPinnedPeer: sourcePeerKey !== "",
      identityMode: "unpinned",
    })
      ? 1
      : 0)
  );
}

/** Alert name length plus the fatal alert level. */
export function dtlsAlertInfo(value: number): number {
  return (alertDescName(value)?.length ?? -1) + AlertLevel.fatal;
}

/** Exercises the DTLS protocol-version helpers and error classes. */
export function dtlsVersionHelpers(wire: number): number {
  const parsed = wireToDtlsVersion(wire) ?? DtlsVersion.V1_2;
  const normalized = normalizeProtocolVersions([parsed, DtlsVersion.V1_3]);
  return (
    wireVersionToNumber(numberToWireVersion(wire)) +
    (supportsVersion(normalized, parsed) ? 1 : 0) +
    dtlsVersionToWire(parsed) +
    selectVersion(normalized, [parsed]).length +
    peerVersionsFromSupportedVersionsWire([wire]).length +
    protocolVersionsToWire(normalized).length +
    WireVersion.DTLS_1_2.major +
    new ProtocolVersionError("x").code.length +
    new DtlsVersionSelected(parsed).code.length +
    dtlsVersionToWire(parsed)
  );
}

/** deSerialize -> serialize of a ClientHello pre_shared_key body. */
export function offeredPsksRoundTrip(data: Uint8Array): Uint8Array {
  return OfferedPsks.fromData(Buffer.from(data)).serializeData();
}

/** ClientHello pre_shared_key body of one external PSK (placeholder binder). */
export function externalPskOffer(identity: Uint8Array): Uint8Array {
  return OfferedPsks.forExternalPsk(Buffer.from(identity)).extension.data;
}

/** External PSK helpers: key exchange mode, selected index and binder length. */
export function pskHelpersSum(index: number): number {
  const modes = parsePskKeyExchangeModes(pskKeyExchangeModesExtension().data);
  return (
    (modes[0] === PSK_DHE_KE_MODE ? 1 : 0) +
    parseSelectedPsk(selectedPskExtension(index).data) +
    PSK_BINDER_LENGTH
  );
}

/** DTLS 1.2 association state for the record builder and parser (no transport). */
class RecordState {
  options: { mtu?: number; protocolVersions?: DtlsVersion[] };
  version = { major: 254, minor: 253 };
  sessionId = "facade";
  epoch: number;
  remoteEpoch = 0;
  sequenceNumber = 0;
  lastFlight: Handshake[] = [];
  private recordSequenceNumber = 0;

  constructor(epoch: number, mtu: number) {
    this.epoch = epoch;
    this.options = { mtu: mtu > 0 ? mtu : undefined };
  }

  nextRecordSequenceNumber(_epoch?: number): number {
    return this.recordSequenceNumber++;
  }
}

/** Record "protection" for the smoke: XOR with one key byte (not a cipher). */
class XorRecordCipher {
  private readonly key: number;

  constructor(key: number) {
    this.key = key;
  }

  encryptPacket(pkt: DtlsPlaintext): DtlsPlaintext {
    return new DtlsPlaintext(pkt.recordLayerHeader, this.apply(pkt.fragment));
  }

  decryptPacket(pkt: DtlsPlaintext): Buffer {
    return this.apply(pkt.fragment);
  }

  private apply(data: Buffer): Buffer {
    const out = Buffer.alloc(data.length);
    for (let i = 0; i < data.length; i++) out[i] = data[i] ^ this.key;
    return out;
  }
}

/**
 * Datagrams of a DTLS 1.2 flight with one Finished message of `body`, cut and
 * packed for `mtu` (0: the default), concatenated.
 */
export function dtls12FlightDatagrams(
  body: Uint8Array,
  epoch: number,
  mtu: number,
  key: number,
): Uint8Array {
  const state = new RecordState(epoch, mtu);
  assertDtls12Mtu(state.options.mtu);
  const cipher = new XorRecordCipher(key);
  const fragments = createFragments(state)([new Finished(Buffer.from(body))]);
  const records = serializeFlightRecords(
    state,
    fragments.map((fragment) => ({
      type: ContentType.handshake,
      epoch,
      fragment: fragment.serialize(),
    })),
    (record) =>
      epoch > 0 ? cipher.encryptPacket(record).serialize() : record.serialize(),
  );
  return Buffer.concat(packDatagrams(records, dtls12DatagramSize(state)));
}

/** One DTLS 1.2 record of `type` with `fragment`. */
export function dtls12Record(
  type: number,
  fragment: Uint8Array,
  epoch: number,
  sequenceNumber: number,
): Uint8Array {
  const [record] = createPlaintext(new RecordState(epoch, 0))(
    [{ type, fragment: Buffer.from(fragment) }],
    sequenceNumber,
  );
  return record.serialize();
}

/** An alert record protected with `key` when `epoch` > 0. */
export function dtls12AlertRecord(
  level: number,
  description: number,
  epoch: number,
  key: number,
): Uint8Array {
  return createAlertRecord(
    new RecordState(epoch, 0),
    new XorRecordCipher(key),
    { level, description },
  );
}

/**
 * Content types of the messages in a datagram as `type,type;remoteEpoch|log
 * count`, or `error: <message>` when a record is rejected.
 */
export function dtls12DatagramSummary(
  datagram: Uint8Array,
  epoch: number,
  key: number,
): string {
  const state = new RecordState(epoch, 0);
  let logs = 0;
  const count = () => {
    logs++;
  };
  const parse = parsePlainText(state, new XorRecordCipher(key), {
    log: count,
    err: count,
  });
  const types: number[] = [];
  try {
    for (const record of parsePacket(Buffer.from(datagram))) {
      for (const message of parse(record)) types.push(message.type);
    }
  } catch (error) {
    return `error: ${error instanceof Error ? error.message : "unknown"}`;
  }
  return `${types.join(",")};${state.remoteEpoch}|${logs}`;
}

/** Reaction to an alert and the DtlsAlertError message for it. */
export function dtls12AlertReaction(
  level: number,
  description: number,
  remote: boolean,
): string {
  const alert = { level, description };
  const error = new DtlsAlertError(alert, remote ? "remote" : "local");
  return `${classifyAlert(alert)}:${error.message}`;
}

/** References the DTLS 1.2 record size constants. */
export function dtls12RecordSizeSum(epoch: number, mtu: number): number {
  return (
    dtls12MaxFragmentLength(new RecordState(epoch, mtu)) +
    DTLS12_DEFAULT_DATAGRAM_SIZE +
    DTLS12_MIN_DATAGRAM_SIZE +
    UDP_MAX_PAYLOAD +
    Object.keys(DTLS12_RECORD_EXPANSION).length
  );
}
