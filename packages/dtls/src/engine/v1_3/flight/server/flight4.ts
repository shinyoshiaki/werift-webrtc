import { createHandshakeDatagram } from "../../../../carrier/direct";
import { CipherSuite, type Dtls13NamedGroups } from "../../../../cipher/const";
import {
  createServerKeyShare,
  isHybridNamedGroup,
} from "../../../../cipher/tls13/keyExchange";
import {
  selectSignatureScheme,
  signCertificateVerify,
} from "../../../../cipher/tls13/signature";
import { SrtpContext } from "../../../../context/srtp";
import { HandshakeType } from "../../../../handshake/const";
import {
  CookieExtension,
  clientHelloImmutableFieldsHash,
  verifyAddressCookie,
} from "../../../../handshake/extensions/cookie";
import { EllipticCurves } from "../../../../handshake/extensions/ellipticCurves";
import { KeyShare } from "../../../../handshake/extensions/keyShare";
import { selectedPskExtension } from "../../../../handshake/extensions/preSharedKey";
import { SignatureAlgorithms } from "../../../../handshake/extensions/signatureAlgorithms";
import { SupportedVersions } from "../../../../handshake/extensions/supportedVersions";
import { UseSRTP } from "../../../../handshake/extensions/useSrtp";
import { ClientHello } from "../../../../handshake/message/client/hello";
import { Finished } from "../../../../handshake/message/finished";
import { ServerHello } from "../../../../handshake/message/server/hello";
import { Certificate13 } from "../../../../handshake/message/tls13/certificate";
import { CertificateRequest13 } from "../../../../handshake/message/tls13/certificateRequest";
import { CertificateVerify13 } from "../../../../handshake/message/tls13/certificateVerify";
import { EncryptedExtensions } from "../../../../handshake/message/tls13/encryptedExtensions";
import { DtlsRandom } from "../../../../handshake/random";
import type { SrtpProfile } from "../../../../imports/rtp";
import { resolveAddressCookiePeerKey } from "../../../../peer";
import { AlertDesc, ContentType } from "../../../../record/const";
import { FragmentedHandshake } from "../../../../record/message/fragment";
import {
  createEpochProtection,
  serializePlaintextRecord,
} from "../../../../record/v1_3/record";
import type { Extension } from "../../../../typings/domain";
import {
  DTLS_1_2_VERSION,
  DTLS_1_3_VERSION,
  DtlsProtocolError,
  DtlsVersion,
  peerVersionsFromSupportedVersionsWire,
  selectVersion,
  WireVersion,
} from "../../../../version";
import { serverHelloDatagrams } from "../../flight-tx";
import type { Dtls13Host } from "../../host";
import { HandshakeTranscript } from "../../transcript";
import { assertUniqueExtensions, EXT_EARLY_DATA } from "../extensions";
import { findOfferedPsk, verifyPskBinder } from "../psk";

/**
 * Flight 4 (server): process ClientHello, then send ServerHello + encrypted flight.
 */
export async function onClientHello(
  this: Dtls13Host,
  body: Buffer,
  messageSeq: number,
): Promise<void> {
  const ch = ClientHello.deSerialize(body);
  assertUniqueExtensions(ch.extensions, "ClientHello");

  // RFC 9147: legacy_version MUST be DTLS 1.2 (0xfefd)
  const chVer =
    ((ch.clientVersion.major & 0xff) << 8) | (ch.clientVersion.minor & 0xff);
  if (chVer !== DTLS_1_2_VERSION) {
    throw new DtlsProtocolError(
      `illegal_parameter: ClientHello.legacy_version 0x${chVer.toString(16)} must be 0xfefd`,
      AlertDesc.IllegalParameter,
    );
  }

  // RFC 9147 / TLS 1.3: compression_methods MUST be exactly [0]
  if (ch.compressionMethods.length !== 1 || ch.compressionMethods[0] !== 0) {
    throw new DtlsProtocolError(
      "illegal_parameter: ClientHello.compression_methods must be [0]",
      AlertDesc.IllegalParameter,
    );
  }

  // RFC 9147: DTLS 1.3 ClientHello.legacy_cookie MUST be zero-length
  // Throw only — never fail() here (pre-cookie spoofed source DoS).
  if (ch.cookie.length !== 0) {
    throw new DtlsProtocolError(
      "illegal_parameter: DTLS 1.3 ClientHello legacy_cookie must be empty",
      AlertDesc.IllegalParameter,
    );
  }

  // RFC 9147: do not use TLS compatibility mode — never echo legacy_session_id
  // (always reply with zero-length session_id in HRR/ServerHello).
  this.sessionId = Buffer.alloc(0);

  // Cookie (if any) is verified later; do NOT wipe other peers' pre-cookie
  // attempts when a new cookie-less CH arrives (stateless cookie + per-peer map).

  // Track offered extensions for EncryptedExtensions allowlist
  this.clientOfferedExtensionTypes = new Set(ch.extensions.map((e) => e.type));

  // Budget this CH before any epoch-0 reply (version alert / HRR). Without
  // RX accounting, pre-cookie anti-amplification blocks protocol_version(70).
  // Do NOT acceptAssociationPeer() yet under dtls-cookie: a valid cookie-less
  // ClientHello must not permanently lock the association (return-routability).
  this.accountCurrentDatagramForAntiAmp();

  // Version negotiation MUST run before cipher-suite selection so a 1.2-only
  // ClientHello (often without 0x1301) gets protocol_version(70) rather than
  // handshake_failure. Pre-cookie path still does not fail() the association
  // (sendProtocolVersionAlert); alert is directed at currentPeerAddr.
  const versionsExt = ch.extensions.find(
    (e) => e.type === SupportedVersions.type,
  );
  if (!versionsExt) {
    await this.sendProtocolVersionAlert(this.currentPeerAddr);
    return;
  }
  const sv = SupportedVersions.fromData(versionsExt.data, false);
  // Engine is DTLS 1.3: require peer to include 1.3 in supported_versions
  const peerVersions = peerVersionsFromSupportedVersionsWire(sv.versions);
  try {
    const selected = selectVersion(
      this.offeredProtocolVersions.length
        ? this.offeredProtocolVersions
        : [DtlsVersion.V1_3],
      peerVersions,
    );
    if (selected !== DtlsVersion.V1_3) {
      await this.sendProtocolVersionAlert(this.currentPeerAddr);
      return;
    }
  } catch {
    await this.sendProtocolVersionAlert(this.currentPeerAddr);
    return;
  }
  if (!sv.versions.includes(DTLS_1_3_VERSION)) {
    await this.sendProtocolVersionAlert(this.currentPeerAddr);
    return;
  }

  // Cipher suite selection: must offer TLS_AES_128_GCM_SHA256 (0x1301)
  // (after version check so 1.2-only peers get protocol_version, not suite fail)
  if (!ch.cipherSuites.includes(CipherSuite.TLS_AES_128_GCM_SHA256_0x1301)) {
    throw new DtlsProtocolError(
      "handshake_failure: ClientHello does not offer TLS_AES_128_GCM_SHA256",
      AlertDesc.HandshakeFailure,
    );
  }

  // signature_algorithms is mandatory for certificate authentication (RFC 8446 §4.2.3)
  // but not for a connection that only authenticates with its external PSK.
  const offeredPsk = this.requiresExternalPsk
    ? findOfferedPsk(this, ch.extensions)
    : undefined;
  const sigExt = ch.extensions.find((e) => e.type === SignatureAlgorithms.type);
  if (!sigExt && !offeredPsk) {
    throw new DtlsProtocolError(
      "missing_extension: ClientHello missing signature_algorithms",
      AlertDesc.MissingExtension,
    );
  }
  if (sigExt) {
    try {
      const schemes = SignatureAlgorithms.fromData(sigExt.data).schemes;
      if (!schemes.length) {
        throw new DtlsProtocolError(
          "missing_extension: ClientHello signature_algorithms empty",
          AlertDesc.MissingExtension,
        );
      }
      this.peerSignatureSchemes = schemes;
    } catch (e) {
      if (e instanceof DtlsProtocolError) throw e;
      throw new DtlsProtocolError(
        "decode_error: ClientHello signature_algorithms invalid",
        AlertDesc.DecodeError,
      );
    }
  }

  // supported_groups is mandatory for (EC)DHE (RFC 8446 §9.2 / §4.2.7)
  const sgExt = ch.extensions.find((e) => e.type === EllipticCurves.type);
  if (!sgExt) {
    throw new DtlsProtocolError(
      "missing_extension: ClientHello missing supported_groups",
      AlertDesc.MissingExtension,
    );
  }
  let clientSupportedGroups: number[];
  try {
    clientSupportedGroups = EllipticCurves.fromData(sgExt.data).data;
  } catch {
    throw new DtlsProtocolError(
      "decode_error: ClientHello supported_groups invalid",
      AlertDesc.DecodeError,
    );
  }
  if (!clientSupportedGroups.length) {
    throw new DtlsProtocolError(
      "missing_extension: ClientHello supported_groups empty",
      AlertDesc.MissingExtension,
    );
  }
  const groupIntersection = this.groups.filter((g) =>
    clientSupportedGroups.includes(g),
  );
  if (groupIntersection.length === 0) {
    throw new DtlsProtocolError(
      "handshake_failure: no overlapping named groups (supported_groups ∩ server groups empty)",
      AlertDesc.HandshakeFailure,
    );
  }

  // key_share is mandatory for (EC)DHE ClientHello (RFC 8446 §9.2)
  const keyShareExt = ch.extensions.find((e) => e.type === KeyShare.type);
  if (!keyShareExt) {
    throw new DtlsProtocolError(
      "missing_extension: ClientHello missing key_share",
      AlertDesc.MissingExtension,
    );
  }
  const ks = KeyShare.fromClientData(keyShareExt.data);
  const shares = ks.clientShares ?? [];
  // RFC 8446 §4.2.8: one KeyShareEntry per group at most
  const offeredShareGroups = new Set(shares.map((s) => s.group));
  if (offeredShareGroups.size !== shares.length) {
    throw new DtlsProtocolError(
      "illegal_parameter: ClientHello key_share lists a group twice",
      AlertDesc.IllegalParameter,
    );
  }
  // Server preference decides among the client's shares (only groups in the
  // intersection, not merely server groups), so the client's share order
  // cannot steer the server to a group it ranks lower.
  const shareGroup = groupIntersection.find((g) => offeredShareGroups.has(g));
  // Hybrid upgrade: when the server ranks a hybrid group the client supports
  // (supported_groups) above the share it would pick but the client sent no
  // share for it, ask for it with HRR instead of settling for ECDHE. Only on
  // the first ClientHello: after an HRR (or with a cookie) the shares are final.
  // Test: tests/e2e/self13_hybrid.test.ts "server hybrid preferred × client with X25519 share only and hybrid in supported_groups: HRR for X25519MLKEM768"
  const mayUpgrade =
    !this.awaitingHrr &&
    this.hrrCount === 0 &&
    !ch.extensions.some((e) => e.type === CookieExtension.type);
  const upgradeGroup = mayUpgrade
    ? groupIntersection.find(
        (g) =>
          isHybridNamedGroup(g) &&
          !offeredShareGroups.has(g) &&
          // Without any acceptable share the HRR group below is already the
          // server's first choice, so only a share-backed pick is upgraded.
          shareGroup !== undefined &&
          groupIntersection.indexOf(g) < groupIntersection.indexOf(shareGroup),
      )
    : undefined;
  const clientShare =
    upgradeGroup === undefined && shareGroup !== undefined
      ? shares.find((s) => s.group === shareGroup)
      : undefined;
  // HRR selected_group: the hybrid upgrade, else the first intersection
  // group not already in client key_share
  const hrrGroupCandidate =
    upgradeGroup ?? groupIntersection.find((g) => !offeredShareGroups.has(g));
  const needGroupHrr = !clientShare;
  if (needGroupHrr && hrrGroupCandidate === undefined) {
    throw new DtlsProtocolError(
      "handshake_failure: client key_share has no acceptable group and no HRR candidate in intersection",
      AlertDesc.HandshakeFailure,
    );
  }

  // Address validation via TLS cookie (HRR). Cookie is stateless and embeds
  // CH1 message_hash + optional selected_group so other sources cannot wipe
  // the verified material by sending a second cookie-less CH.
  // Combined cookie+group HRR when both needed (single HRR only).
  if (this.addressValidation === "dtls-cookie" && !this.addressValidated) {
    const cookieExt = ch.extensions.find(
      (e) => e.type === CookieExtension.type,
    );
    if (!cookieExt) {
      // Unauthenticated CH: reply HRR to *this* source only. Store attempt
      // under peerKey; never clear other peers' attempts.
      const peer = this.cookiePeerKey();
      await this.sendHelloRetryRequest(
        needGroupHrr ? hrrGroupCandidate : undefined,
        true,
        body,
        peer,
      );
      return;
    }
    let cookieBuf: Buffer;
    try {
      cookieBuf = CookieExtension.fromData(cookieExt.data).cookie;
    } catch (e) {
      throw new DtlsProtocolError(
        `illegal_parameter: malformed cookie extension (${e instanceof Error ? e.message : String(e)})`,
        AlertDesc.IllegalParameter,
      );
    }
    const bindPeer = resolveAddressCookiePeerKey(
      this.peerIdentityMode,
      this.currentPeerKey,
      this.associationPeerKey(),
    );
    const verified = verifyAddressCookie(
      this.cookieSecret,
      cookieBuf,
      bindPeer,
    );
    if (!verified) {
      // RFC 9147 §5.1: invalid cookie → illegal_parameter (this attempt only)
      throw new DtlsProtocolError(
        "illegal_parameter: invalid DTLS cookie (peer address or ClientHello binding mismatch)",
        AlertDesc.IllegalParameter,
      );
    }
    // Restore CH1 for optional field checks from per-peer map when present
    const attempt = this.getPreCookieAttempt(bindPeer);
    if (attempt?.ch1MessageHash.equals(verified.ch1MessageHash)) {
      this.firstClientHelloBody = attempt.ch1Body;
    } else {
      // Stateless path: no CH1 body — transcript uses precomputed message_hash
      this.firstClientHelloBody = undefined;
    }
    this.cookieClientHelloHash = verified.ch1MessageHash;
    this.hrrHadCookie = true;
    this.hrrSelectedGroup = verified.selectedGroup;
    this.hrrCount = 1;
    this.awaitingHrr = true;
    this.tlsCookie = Buffer.from(cookieBuf);
    // Rebuild transcript: message_hash(CH1) + reconstructed HRR
    this.transcript = new HandshakeTranscript();
    this.transcript.replaceWithPrecomputedMessageHash(verified.ch1MessageHash);
    const hrrBody = this.buildHelloRetryRequestBody(
      verified.selectedGroup,
      cookieBuf,
    );
    this.transcript.add(HandshakeType.server_hello_2, hrrBody);
    this.messageSeq = 0; // last server HS was HRR seq 0

    // CH2 ≒ CH1 (RFC 8446 §4.1.4): full body compare when map hit; otherwise
    // verify immutable-fields digest embedded in the stateless cookie.
    if (this.firstClientHelloBody) {
      this.validateClientHelloAfterHrr(this.firstClientHelloBody, ch, body);
    } else {
      const imm2 = clientHelloImmutableFieldsHash(body, {
        hrrSelectedGroup: verified.selectedGroup,
      });
      if (!imm2.equals(verified.ch1ImmutableHash)) {
        throw new DtlsProtocolError(
          "illegal_parameter: ClientHello2 immutable fields do not match cookie-bound ClientHello1",
          AlertDesc.IllegalParameter,
        );
      }
      // key_share shape when HRR selected_group was present
      if (verified.selectedGroup !== undefined) {
        const shares = ks.clientShares ?? [];
        if (shares.length !== 1 || shares[0].group !== verified.selectedGroup) {
          throw new DtlsProtocolError(
            `illegal_parameter: ClientHello2 key_share must be a single entry for HRR selected_group 0x${verified.selectedGroup.toString(16)}`,
            AlertDesc.IllegalParameter,
          );
        }
      }
      // early_data must not appear after HRR
      if (ch.extensions.some((e) => e.type === EXT_EARLY_DATA)) {
        throw new DtlsProtocolError(
          "illegal_parameter: ClientHello2 must not contain early_data after HRR",
          AlertDesc.IllegalParameter,
        );
      }
    }

    this.addressValidated = true;
    // Cookie validates return-routability — lock + pin this association
    this.acceptAssociationPeer();
    this.pinPeer(
      this.associationPeerKey(),
      this.currentPeerAddr ?? this.getSendAddr(),
    );
    this.clearPreCookieAttempts();
    // Group HRR already satisfied by CH2 if selected_group was in cookie
    if (needGroupHrr && verified.selectedGroup === undefined) {
      throw new DtlsProtocolError(
        "illegal_parameter: cookie did not carry selected_group required for key_share",
        AlertDesc.IllegalParameter,
      );
    }
  } else {
    // ice-authenticated / none: first fully validated CH locks association
    this.acceptAssociationPeer();
    // After HRR without cookie path (group-only HRR on trusted address)
    if (this.awaitingHrr && this.firstClientHelloBody) {
      this.validateClientHelloAfterHrr(this.firstClientHelloBody, ch, body);
    }
  }

  if (needGroupHrr && this.addressValidated) {
    // Trusted address (none/ice) or post-cookie still needs group HRR only
    // (dtls-cookie with group already combined into cookie HRR above).
    if (this.addressValidation === "dtls-cookie") {
      // Cookie path should have combined group into the cookie HRR
      // If we still need group after cookie, CH2 was wrong
      throw new DtlsProtocolError(
        "illegal_parameter: ClientHello2 still has no acceptable key_share after cookie HRR",
        AlertDesc.IllegalParameter,
      );
    }
    this.firstClientHelloBody = this.firstClientHelloBody ?? body;
    if (this.hrrCount >= 1) {
      throw new DtlsProtocolError(
        "second HelloRetryRequest not allowed",
        AlertDesc.UnexpectedMessage,
      );
    }
    this.hrrCount += 1;
    await this.sendHelloRetryRequest(hrrGroupCandidate, false, body);
    return;
  }

  if (!clientShare) {
    throw new DtlsProtocolError(
      "handshake_failure: ClientHello has no acceptable key_share",
      AlertDesc.HandshakeFailure,
    );
  }
  this.remoteKeyShare = clientShare;
  this.selectedGroup = clientShare.group as Dtls13NamedGroups;
  this.clientRandom = DtlsRandom.from(ch.random as any);
  // sessionId stays zero-length for DTLS 1.3 (no echo)
  // Server message_seq: first ServerHello is 0; after HRR (already 0) continue at 1
  if (!this.awaitingHrr) {
    this.messageSeq = -1; // sendServerFlight does +=1 → ServerHello seq 0
  }
  // if post-HRR, messageSeq remains 0 from HRR; sendServerFlight +=1 → SH seq 1

  // use_srtp (RFC 5764): strict decode; pick one mutually supported profile
  const srtpExt = ch.extensions.find((e) => e.type === UseSRTP.type);
  if (srtpExt) {
    let use: UseSRTP;
    try {
      use = UseSRTP.fromData(srtpExt.data);
    } catch (e) {
      throw new DtlsProtocolError(
        `decode_error: malformed use_srtp in ClientHello: ${e instanceof Error ? e.message : String(e)}`,
        AlertDesc.DecodeError,
      );
    }
    if (!use.profiles.length) {
      throw new DtlsProtocolError(
        "illegal_parameter: use_srtp profiles empty in ClientHello",
        AlertDesc.IllegalParameter,
      );
    }
    // Store client MKI for EE response echo check
    this.clientOfferedSrtpMki = Buffer.from(use.mki ?? Buffer.alloc(0));
    if (this.options.srtpProfiles?.length) {
      const match = SrtpContext.findMatchingSRTPProfile(
        use.profiles as SrtpProfile[],
        this.options.srtpProfiles,
      );
      if (match !== undefined) {
        this.negotiatedSrtpProfile = match;
      }
      // No shared profile: omit use_srtp from EE (do not abort handshake)
    }
  }

  if (offeredPsk) {
    const prior = this.awaitingHrr ? this.transcript.bytes : Buffer.alloc(0);
    verifyPskBinder(this, offeredPsk, prior, body);
  }

  // Transcript after HRR: message_hash(CH1) + HRR already set; else fresh CH
  // Do NOT touch nextReceiveSeq here — enqueueHandshake owns it (avoids double-increment).
  if (this.awaitingHrr) {
    // second CH after HRR — transcript already has message_hash + HRR
    // (cookie path rebuilds it even without firstClientHelloBody)
    this.transcript.add(HandshakeType.client_hello_1, body);
    this.awaitingHrr = false;
  } else {
    this.transcript = new HandshakeTranscript();
    this.transcript.add(HandshakeType.client_hello_1, body);
  }

  await this.sendServerFlight();
}

export async function sendServerFlight(this: Dtls13Host): Promise<void> {
  const group = this.selectedGroup;
  if (group === undefined || !this.remoteKeyShare) {
    throw new Error("sendServerFlight: no client key_share selected");
  }
  // Key exchange — ECDHE: ephemeral key pair + DH; X25519MLKEM768: ML-KEM
  // encapsulate + X25519 DH. Runs only for the ClientHello that gets a
  // ServerHello (after cookie validation when dtls-cookie is on), never for
  // one answered with HRR. Cryptographically invalid share (wrong length,
  // ML-KEM modulus check, X25519 low-order) → illegal_parameter (not timeout).
  let serverShare: { keyExchange: Buffer; sharedSecret: Buffer };
  try {
    serverShare = createServerKeyShare(group, this.remoteKeyShare.keyExchange);
  } catch (e) {
    throw new DtlsProtocolError(
      `illegal_parameter: invalid peer key_share / ECDH (${e instanceof Error ? e.message : String(e)})`,
      AlertDesc.IllegalParameter,
    );
  }

  // ServerHello (plaintext epoch 0)
  this.serverRandom = new DtlsRandom();
  const shExtensions: Extension[] = [
    SupportedVersions.forServer(DTLS_1_3_VERSION).serverExtension,
    KeyShare.forServer({
      group,
      keyExchange: serverShare.keyExchange,
    }).serverExtension,
  ];
  if (this.pskSelected) {
    shExtensions.push(selectedPskExtension(this.selectedPskIndex));
  }
  // use_srtp is carried in EncryptedExtensions (TLS 1.3), not ServerHello

  // DTLS 1.3: zero-length legacy_session_id (RFC 9147 — no TLS compatibility mode)
  const sh = new ServerHello(
    WireVersion.DTLS_1_2,
    this.serverRandom,
    Buffer.alloc(0),
    CipherSuite.TLS_AES_128_GCM_SHA256_0x1301,
    0,
    shExtensions,
  );
  this.messageSeq += 1;
  sh.messageSeq = this.messageSeq;
  const shBody = sh.serialize();
  this.transcript.add(HandshakeType.server_hello_2, shBody);

  const hsSecrets = this.keySchedule.deriveHandshakeSecrets(
    serverShare.sharedSecret,
    this.transcript.bytes,
    this.requiresExternalPsk ? this.usableExternalPsk().key : undefined,
  );
  this.handshakeSecret = hsSecrets.handshakeSecret;
  this.negotiatedGroup = group;
  this.clientHsTraffic = hsSecrets.clientHandshakeTrafficSecret;
  this.serverHsTraffic = hsSecrets.serverHandshakeTrafficSecret;

  // Install epoch 2 keys
  const ep2 = createEpochProtection(2);
  ep2.writeKeys = this.keySchedule.trafficKeys(this.serverHsTraffic);
  ep2.readKeys = this.keySchedule.trafficKeys(this.clientHsTraffic);
  this.installEpoch(2, ep2);
  this.writeEpoch = 2;
  this.readEpoch = 2;

  // EncryptedExtensions (may include use_srtp)
  const eeExts: Extension[] = [];
  if (this.negotiatedSrtpProfile !== undefined) {
    // RFC 5764: single selected profile; MKI must match client offer
    eeExts.push(
      UseSRTP.create(
        [this.negotiatedSrtpProfile as SrtpProfile],
        Buffer.from(this.clientOfferedSrtpMki),
      ).extension,
    );
  }
  const ee = new EncryptedExtensions(eeExts);
  this.messageSeq += 1;
  ee.messageSeq = this.messageSeq;
  const eeBody = ee.serialize();
  this.transcript.add(HandshakeType.encrypted_extensions_8, eeBody);

  const encFragsList: FragmentedHandshake[] = [];

  // Optional CertificateRequest for mutual auth
  if (this.options.certificateRequest && !this.pskSelected) {
    // RFC 8446 §4.3.2: certificate_request_context MUST be zero-length in
    // the main handshake (non-zero only for post-handshake authentication).
    this.certificateRequestContext = Buffer.alloc(0);
    this.expectClientCertificate = true;
    // Advertise schemes we accept for client CertificateVerify
    this.certificateRequestSignatureSchemes = [
      ...this.localOfferedSignatureSchemes,
    ];
    const cr = CertificateRequest13.create(
      this.certificateRequestContext,
      this.certificateRequestSignatureSchemes,
    );
    this.messageSeq += 1;
    cr.messageSeq = this.messageSeq;
    this.transcript.add(HandshakeType.certificate_request_13, cr.serialize());
    const crf = cr.toFragment();
    crf.message_seq = cr.messageSeq;
    encFragsList.push(crf);
  }

  if (!this.pskSelected) appendServerCertificate(this, encFragsList);

  // Finished
  const verifyData = this.keySchedule.verifyData(
    this.serverHsTraffic,
    this.transcript.bytes,
  );
  const fin = new Finished(verifyData);
  this.messageSeq += 1;
  fin.messageSeq = this.messageSeq;
  const finBody = fin.serialize();
  this.transcript.add(HandshakeType.finished_20, finBody);
  {
    const f = fin.toFragment();
    f.message_seq = fin.messageSeq;
    encFragsList.push(f);
  }

  // EncryptedExtensions first in the encrypted flight (use_srtp lives here, not SH)
  {
    const f = ee.toFragment();
    f.message_seq = ee.messageSeq!;
    encFragsList.unshift(f);
  }

  // Derive application secrets after server Finished is in transcript
  const appSecrets = this.keySchedule.deriveApplicationSecrets(
    this.handshakeSecret!,
    this.transcript.bytes,
  );
  this.clientAppTraffic = appSecrets.clientApplicationTrafficSecret;
  this.serverAppTraffic = appSecrets.serverApplicationTrafficSecret;
  this.exporterMasterSecret = appSecrets.exporterMasterSecret;

  // Epoch 3: install both directions after server Finished so reordered
  // epoch-3 records (ACK / early app data) can decrypt; app delivery gated on connected.
  const ep3 = createEpochProtection(3);
  ep3.writeKeys = this.keySchedule.trafficKeys(this.serverAppTraffic);
  ep3.readKeys = this.keySchedule.trafficKeys(this.clientAppTraffic!);
  this.installEpoch(3, ep3);

  // Send ServerHello in epoch 0, then encrypted messages in epoch 2.
  // Keep SH for retransmit alongside the encrypted flight until ACK.
  const shFrag = sh.toFragment();
  shFrag.message_seq = sh.messageSeq!;
  this.pendingServerHelloSource = new FragmentedHandshake(
    shFrag.msg_type,
    shFrag.length,
    shFrag.message_seq,
    shFrag.fragment_offset,
    shFrag.fragment_length,
    Buffer.from(shFrag.fragment),
  );
  // One record when it fits the MTU (classic ECDHE); the hybrid ServerHello
  // (1120-byte key_share) is fragmented like any other handshake message.
  const shDatagrams = serverHelloDatagrams(
    this,
    this.pendingServerHelloSource,
    this.carrier.getMtu(),
  ) ?? [
    serializePlaintextRecord(
      ContentType.handshake,
      0,
      this.nextEpoch0RecordSequence(),
      shFrag.serialize(),
    ),
  ];
  this.pendingServerHello = shDatagrams.map((bytes, i) =>
    createHandshakeDatagram(bytes, this.flightId + 1, i, true),
  );
  // Budget-checked (same anti-amp path as flights / ACK / alerts)
  const shLength = shDatagrams.reduce((n, d) => n + d.length, 0);
  if (!this.consumeSendBudget(shLength)) {
    throw new Error("anti-amplification: budget exhausted for ServerHello");
  }
  for (const datagram of this.pendingServerHello) {
    await this.carrier.send(datagram, this.getSendAddr());
  }

  await this.sendHandshakeFlight(encFragsList, 2, true);
  this.localFinishedSent = true;
  this.serverFlightComplete = true;
  // Server can send early app data on epoch 3 after its Finished (WARP); optional
  this.writeEpoch = 3;
  this.markWriteReady();
  this.hsPhase = this.expectClientCertificate
    ? "wait_client_cert"
    : "wait_client_finished";
  // Not before: when a send above fails, the phase still accepts a ClientHello
  // and its binder has to be checked again.
  this.dropExternalPsk();
}

/** Certificate + CertificateVerify of a certificate-authenticated handshake. */
function appendServerCertificate(
  host: Dtls13Host,
  encFragsList: FragmentedHandshake[],
): void {
  // Certificate
  const cert = new Certificate13(Buffer.alloc(0), [host.certDer]);
  host.messageSeq += 1;
  cert.messageSeq = host.messageSeq;
  const certBody = cert.serialize();
  host.transcript.add(HandshakeType.certificate_11, certBody);
  {
    const f = cert.toFragment();
    f.message_seq = cert.messageSeq;
    encFragsList.push(f);
  }

  // CertificateVerify: peer ClientHello signature_algorithms ∩ local key
  let serverCvScheme: number;
  try {
    serverCvScheme = selectSignatureScheme(
      host.keyPem,
      host.peerSignatureSchemes,
    );
  } catch (e) {
    throw new DtlsProtocolError(
      e instanceof Error ? e.message : String(e),
      AlertDesc.HandshakeFailure,
    );
  }
  const { algorithm, signature } = signCertificateVerify(
    host.keyPem,
    true,
    host.transcript.bytes,
    serverCvScheme,
  );
  const cv = new CertificateVerify13(algorithm, signature);
  host.messageSeq += 1;
  cv.messageSeq = host.messageSeq;
  const cvBody = cv.serialize();
  host.transcript.add(HandshakeType.certificate_verify_15, cvBody);
  {
    const f = cv.toFragment();
    f.message_seq = cv.messageSeq;
    encFragsList.push(f);
  }
}
