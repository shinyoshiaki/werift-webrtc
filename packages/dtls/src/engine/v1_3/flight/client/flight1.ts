import { CipherSuite, type Dtls13NamedGroups } from "../../../../cipher/const";
import { dtls12CipherSuites } from "../../../../cipher/dtls12Suites";
import { createClientKeyShare } from "../../../../cipher/tls13/keyExchange";
import { HandshakeType } from "../../../../handshake/const";
import { CookieExtension } from "../../../../handshake/extensions/cookie";
import { EllipticCurves } from "../../../../handshake/extensions/ellipticCurves";
import { ExtendedMasterSecret } from "../../../../handshake/extensions/extendedMasterSecret";
import { KeyShare } from "../../../../handshake/extensions/keyShare";
import {
  OfferedPsks,
  pskKeyExchangeModesExtension,
} from "../../../../handshake/extensions/preSharedKey";
import { RenegotiationIndication } from "../../../../handshake/extensions/renegotiationIndication";
import { SignatureAlgorithms } from "../../../../handshake/extensions/signatureAlgorithms";
import { SupportedVersions } from "../../../../handshake/extensions/supportedVersions";
import { UseSRTP } from "../../../../handshake/extensions/useSrtp";
import { ClientHello } from "../../../../handshake/message/client/hello";
import type { Extension } from "../../../../typings/domain";
import {
  DTLS_1_3_VERSION,
  DtlsVersion,
  protocolVersionsToWire,
  supportsVersion,
  WireVersion,
} from "../../../../version";
import type { Dtls13Host } from "../../host";
import { signPskBinder } from "../psk";

/**
 * Flight 1 / 3: ClientHello (index.ts Figure 3).
 * After HRR, {@link sendClientHello} is reused with a new key_share group.
 */
export async function sendClientHello(
  this: Dtls13Host,
  hrrGroup?: number,
): Promise<void> {
  if (hrrGroup) {
    // CH2 after HRR: a single fresh share for selected_group (RFC 8446
    // §4.1.2). Key pairs of CH1 are dropped, never reused.
    this.selectedGroup = hrrGroup as Dtls13NamedGroups;
    this.clientKeyShares = [createClientKeyShare(this.selectedGroup)];
  } else if (this.clientKeyShares.length === 0) {
    // First ClientHello: one key pair per initial key_share group.
    this.clientKeyShares = this.initialKeyShareGroups.map((g) =>
      createClientKeyShare(g as Dtls13NamedGroups),
    );
  }

  const extensions = this.buildClientHelloExtensions();
  // Dual CH advertises 1.2 cipher suites too so a 1.2-only peer can complete
  // cookie + 1.2 selection without rejecting "only 0x1301" ClientHellos.
  const cipherSuites: number[] = [CipherSuite.TLS_AES_128_GCM_SHA256_0x1301];
  if (supportsVersion(this.offeredProtocolVersions, DtlsVersion.V1_2)) {
    cipherSuites.push(...dtls12CipherSuites(this.options.dtls12CipherSuites));
  }
  const ch = new ClientHello(
    WireVersion.DTLS_1_2, // legacy_version
    this.clientRandom,
    this.sessionId,
    Buffer.alloc(0), // legacy_cookie must be empty in DTLS 1.3
    cipherSuites,
    [0],
    extensions,
  );
  // message_seq: first CH = 0; after HRR second CH increments (new message)
  if (this.awaitingHrr) {
    this.messageSeq = 1;
  } else if (!this.firstClientHelloBody) {
    this.messageSeq = 0;
  }
  // else retransmit: keep messageSeq
  ch.messageSeq = this.messageSeq;

  if (this.requiresExternalPsk) {
    // CH2: message_hash(CH1) + HRR are in the transcript; CH1: nothing yet
    const prior = this.awaitingHrr ? this.transcript.bytes : Buffer.alloc(0);
    signPskBinder(this, ch, prior);
  }
  const body = ch.serialize();
  // Track offered extension types for EncryptedExtensions allowlist (client)
  this.clientOfferedExtensionTypes = new Set(ch.extensions.map((e) => e.type));
  if (!this.firstClientHelloBody) {
    this.firstClientHelloBody = body;
    // Snapshot key_share groups from the first CH for HRR validation
    this.initialKeyShareGroups = this.clientKeyShares.map((s) => s.group);
    this.transcript.add(HandshakeType.client_hello_1, body);
  } else if (this.awaitingHrr) {
    // After HRR, second CH is added after message_hash already set
    this.transcript.add(HandshakeType.client_hello_1, body);
    this.awaitingHrr = false;
  } else {
    // Retransmit: do not re-add to transcript
  }

  const frag = ch.toFragment();
  frag.message_seq = this.messageSeq;
  await this.sendHandshakeFlight([frag], 0, true);
  this.clientExpectsServerFlight = true;
}

export function buildClientHelloExtensions(this: Dtls13Host): Extension[] {
  const exts: Extension[] = [];

  // Dual-stack association may advertise both 1.3 and 1.2 in preference order
  const wireVersions = protocolVersionsToWire(this.offeredProtocolVersions);
  // Always include 1.3 when this engine is used (offered list may be dual)
  if (!wireVersions.includes(DTLS_1_3_VERSION)) {
    wireVersions.unshift(DTLS_1_3_VERSION);
  }
  exts.push(SupportedVersions.forClient(wireVersions).clientExtension);

  // Before key_share, so the cookie is in the first fragment of a hybrid CH2.
  // Test: tests/e2e/self13_hybrid.test.ts "hybrid-preferred client (%s) completes the cookie + hybrid HRR at the default mtu"
  if (this.tlsCookie.length > 0) {
    exts.push(new CookieExtension(this.tlsCookie).extension);
  }

  const curves = EllipticCurves.createEmpty();
  curves.data = this.groups as any;
  exts.push(curves.extension);

  // key_share: the shares made for this ClientHello (initial groups, or the
  // HRR selected_group only)
  exts.push(
    KeyShare.forClient(
      this.clientKeyShares.map((s) => ({
        group: s.group,
        keyExchange: s.keyExchange,
      })),
    ).clientExtension,
  );

  // Dual CH also lists rsa_pkcs1_sha256 so DTLS 1.2 peers (flight2) can match
  // RSA certificates; 1.3 CertificateVerify still rejects PKCS#1.
  const sigSchemes = [...this.localOfferedSignatureSchemes];
  if (
    supportsVersion(this.offeredProtocolVersions, DtlsVersion.V1_2) &&
    !sigSchemes.includes(0x0401)
  ) {
    sigSchemes.push(0x0401); // rsa_pkcs1_sha256 for 1.2 peers only
  }
  // A PSK-only ClientHello takes no certificate (RFC 8446 §9.2)
  if (!this.requiresExternalPsk) {
    exts.push(SignatureAlgorithms.create(sigSchemes).extension);
  }

  // A dual CH is also the ClientHello a DTLS 1.2-only server answers, so it
  // carries the 1.2 extensions the 1.2 association sends (RFC 8446 §4.1.2
  // allows extensions for older offered versions; 1.3 servers ignore them).
  // The cookie CH must match this one (RFC 6347 §4.2.1), and 1.2 servers
  // such as werift before DTLS 1.3 read extended_master_secret from this
  // first CH only: without it they derive a non-EMS master secret while
  // still echoing EMS, and Finished fails to decrypt.
  if (supportsVersion(this.offeredProtocolVersions, DtlsVersion.V1_2)) {
    if (this.options.extendedMasterSecret) {
      exts.push({ type: ExtendedMasterSecret.type, data: Buffer.alloc(0) });
    }
    exts.push(RenegotiationIndication.createEmpty().extension);
  }

  if (this.options.srtpProfiles?.length) {
    // Empty MKI payload (RFC 5764 opaque srtp_mki<0..255> with length 0)
    this.clientOfferedSrtpMki = Buffer.alloc(0);
    exts.push(
      UseSRTP.create(this.options.srtpProfiles, this.clientOfferedSrtpMki)
        .extension,
    );
  }

  if (this.requiresExternalPsk) {
    exts.push(pskKeyExchangeModesExtension());
    // MUST be the last extension (RFC 8446 §4.2.11)
    const { identity } = this.usableExternalPsk();
    exts.push(OfferedPsks.forExternalPsk(identity).extension);
  }

  return exts;
}
