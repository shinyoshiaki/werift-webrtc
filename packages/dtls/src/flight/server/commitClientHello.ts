import {
  CipherSuite,
  NamedCurveAlgorithmList,
  type NamedCurveAlgorithms,
  SignatureAlgorithm,
} from "../../cipher/const";
import { dtls12ServerCipherSuitePreference } from "../../cipher/dtls12Suites";
import { generateKeyPair } from "../../cipher/namedCurve";
import type { CipherContext } from "../../context/cipher";
import type { DtlsContext } from "../../context/dtls";
import { SrtpContext } from "../../context/srtp";
import { EllipticCurves } from "../../handshake/extensions/ellipticCurves";
import { ExtendedMasterSecret } from "../../handshake/extensions/extendedMasterSecret";
import { RenegotiationIndication } from "../../handshake/extensions/renegotiationIndication";
import { Signature } from "../../handshake/extensions/signature";
import { assertUniqueExtensions } from "../../handshake/extensions/unique";
import { UseSRTP } from "../../handshake/extensions/useSrtp";
import type { ClientHello } from "../../handshake/message/client/hello";
import { DtlsRandom } from "../../handshake/random";
import { isStandardHandshakeValidation } from "../../handshake/validation";
import { debug, type SrtpProfile } from "../../imports/rtp";

const log = debug(
  "werift-dtls : packages/dtls/flight/server/commitClientHello.ts : log",
);

/** Fully validated ClientHello negotiation — no association mutation yet. */
export type NegotiatedClientHello = {
  namedCurve: NamedCurveAlgorithms;
  cipherSuite: number;
  remoteRandom: DtlsRandom;
  localRandom: DtlsRandom;
  localKeyPair: ReturnType<typeof generateKeyPair>;
  srtpProfile?: SrtpProfile;
  remoteExtendedMasterSecret: boolean;
};

/**
 * Validate ClientHello and build negotiated locals only.
 * Must not write association state (cipher / srtp / dtls) so a mid-parse failure
 * cannot poison the next peer.
 */
export function validateAndNegotiateClientHello(
  clientHello: ClientHello,
  dtls: DtlsContext,
  cipher: CipherContext,
): NegotiatedClientHello {
  const standard = isStandardHandshakeValidation(
    dtls.options.handshakeValidation,
  );
  if (standard) {
    assertUniqueExtensions(clientHello.extensions, "ClientHello");
  }

  let namedCurve: NamedCurveAlgorithms | undefined;
  let srtpProfile: SrtpProfile | undefined;
  let remoteExtendedMasterSecret = false;

  for (const extension of clientHello.extensions) {
    switch (extension.type) {
      case EllipticCurves.type:
        {
          const curves = EllipticCurves.fromData(extension.data).data;
          log(dtls.sessionId, "curves", curves);
          const curve = curves.filter((c) =>
            NamedCurveAlgorithmList.includes(c as any),
          )[0] as NamedCurveAlgorithms | undefined;
          if (curve === undefined) {
            throw new Error("no overlapping named curve");
          }
          namedCurve = curve;
          log(dtls.sessionId, "curve selected", namedCurve);
        }
        break;
      case Signature.type:
        {
          if (!cipher.signatureHashAlgorithm)
            throw new Error("need to set certificate");

          const signatureHash = Signature.fromData(extension.data).data;
          log(dtls.sessionId, "hash,signature", signatureHash);
          // Test: tests/e2e/self12_peer_auth_signature.test.ts "a signatureHash naming sha384 signs and advertises sha256 (both roles)"
          const signed = cipher.signedSignatureHash;
          if (
            !signed ||
            !signatureHash.some(
              (v) => v.hash === signed.hash && v.signature === signed.signature,
            )
          ) {
            throw new Error("invalid signatureHash");
          }
        }
        break;
      case UseSRTP.type:
        {
          if (!dtls.options?.srtpProfiles?.length) break;

          const useSrtp = UseSRTP.fromData(extension.data, {
            lenient: !standard,
          });
          log(dtls.sessionId, "srtp profiles", useSrtp.profiles);
          const profile = SrtpContext.findMatchingSRTPProfile(
            useSrtp.profiles as SrtpProfile[],
            dtls.options.srtpProfiles,
          );
          if (!profile) {
            throw new Error("no matching SRTP profile");
          }
          srtpProfile = profile;
          log(dtls.sessionId, "srtp profile selected", srtpProfile);
        }
        break;
      case ExtendedMasterSecret.type:
        {
          remoteExtendedMasterSecret = true;
        }
        break;
      case RenegotiationIndication.type:
        {
          log(dtls.sessionId, "RenegotiationIndication", extension.data);
        }
        break;
      case 43:
        {
          const data = extension.data.subarray(1);
          const versions = [...data].map((v) => v.toString(10));
          log("dtls supported version", versions);
        }
        break;
    }
  }

  if (namedCurve === undefined) {
    // Prefer first local supported if peer omitted elliptic_curves (rare)
    namedCurve = NamedCurveAlgorithmList[0] as NamedCurveAlgorithms;
  }

  const suites = clientHello.cipherSuites;
  log(dtls.sessionId, "cipher suites", suites);
  // Server preference for the certificate's key type (`cipherSuites`, default
  // AES-128-GCM then ChaCha20-Poly1305); the client's order is not consulted.
  // Test: tests/handshake/server_cipher_suite.test.ts "a %s certificate offered %s selects %s"
  const suite = dtls12ServerCipherSuitePreference(
    cipher.signatureHashAlgorithm?.signature,
    dtls.options.cipherSuites,
  ).find((s) => suites.includes(s));
  if (suite === undefined) {
    throw new Error("dtls cipher suite negotiation failed");
  }
  log(dtls.sessionId, "selected cipherSuite", suite);

  const localRandom = new DtlsRandom();
  const remoteRandom = DtlsRandom.from(clientHello.random);
  const localKeyPair = generateKeyPair(namedCurve);

  return {
    namedCurve,
    cipherSuite: suite,
    remoteRandom,
    localRandom,
    localKeyPair,
    srtpProfile,
    remoteExtendedMasterSecret,
  };
}

/** Apply a fully negotiated result — only call after validation succeeds. */
export function applyNegotiatedClientHello(
  negotiated: NegotiatedClientHello,
  dtls: DtlsContext,
  cipher: CipherContext,
  srtp: SrtpContext,
): void {
  cipher.namedCurve = negotiated.namedCurve;
  cipher.cipherSuite = negotiated.cipherSuite as any;
  cipher.localRandom = negotiated.localRandom;
  cipher.remoteRandom = negotiated.remoteRandom;
  cipher.localKeyPair = negotiated.localKeyPair;
  if (negotiated.srtpProfile !== undefined) {
    srtp.srtpProfile = negotiated.srtpProfile;
  }
  dtls.remoteExtendedMasterSecret = negotiated.remoteExtendedMasterSecret;
}

/**
 * Commit ClientHello parameters into association cipher/srtp/dtls state.
 *
 * Transactional: validation builds locals first; association is only written
 * after every check succeeds (no partial poison on throw).
 *
 * Call only after DTLS 1.2 HelloVerify cookie verification.
 */
export function commitClientHelloToAssociation(
  clientHello: ClientHello,
  dtls: DtlsContext,
  cipher: CipherContext,
  srtp: SrtpContext,
): void {
  const negotiated = validateAndNegotiateClientHello(clientHello, dtls, cipher);
  applyNegotiatedClientHello(negotiated, dtls, cipher, srtp);
}
