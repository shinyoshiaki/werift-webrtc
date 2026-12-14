import { networkInterfaces } from "node:os";
import {
  type BundlePolicy,
  type CipherSuites,
  NamedCurveAlgorithm,
} from "../../packages/webrtc/src";
import {
  createSelfSignedCertificate,
  type DtlsKeys,
  DtlsVersion,
  HashAlgorithm,
  type PeerConfig,
  SignatureAlgorithm,
} from ".";

export class DtlsKeysContext {
  private static rsa: DtlsKeys;
  private static ecdsa: DtlsKeys;

  static async get() {
    if (this.rsa) {
      return Math.random() > 0.5 ? this.rsa : this.ecdsa;
    }

    this.rsa = await createSelfSignedCertificate({
      signature: SignatureAlgorithm.rsa_1,
      hash: HashAlgorithm.sha256_4,
    });

    this.ecdsa = await createSelfSignedCertificate(
      {
        signature: SignatureAlgorithm.ecdsa_3,
        hash: HashAlgorithm.sha256_4,
      },
      NamedCurveAlgorithm.secp256r1_23,
    );

    return Math.random() > 0.5 ? this.rsa : this.ecdsa;
  }
}

function isPrivateIpv4(address: string) {
  return (
    address.startsWith("10.") ||
    address.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(address)
  );
}

function getIceLiteInterfaceAddress() {
  const interfaces = Object.entries(networkInterfaces());
  const preferred = interfaces
    .filter(([name]) => !/^(docker|br-|veth|tailscale)/.test(name))
    .flatMap(([, addresses]) => addresses ?? [])
    .find(
      (address) =>
        address.family === "IPv4" &&
        !address.internal &&
        isPrivateIpv4(address.address),
    );

  if (preferred) {
    return preferred.address;
  }

  const fallback = interfaces
    .flatMap(([, addresses]) => addresses ?? [])
    .find((address) => address.family === "IPv4" && !address.internal);

  return fallback?.address;
}

export const peerConfig: Promise<Partial<PeerConfig>> = (async () => ({
  iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
  dtls: { keys: await DtlsKeysContext.get() },
  bundlePolicy: "max-bundle" as BundlePolicy,
}))();

export async function peerConfigWithDtls(options?: {
  protocolVersions?: readonly string[];
  helloRetryRequest?: boolean;
  /** SPED + WARP `sendBeforeNomination` (application data before ICE nomination). */
  sendBeforeNomination?: boolean;
  /** PeerConfig.sped (DTLS 1.3 in ICE Binding; Chromium's SPED stays off). */
  sped?: boolean;
  /** PeerConfig.dtls.keyExchange (X25519MLKEM768 hybrid; omitted = classic). */
  keyExchange?: "classic" | "hybrid-preferred" | "hybrid-required";
  /** PeerConfig.dtls.hybridKeyShares (first-ClientHello shares of hybrid-preferred). */
  hybridKeyShares?: "auto" | "hybrid-and-x25519";
  /** PeerConfig.dtls.cipherSuites (DTLS 1.2 cipher suites; omitted = default). */
  cipherSuites?: number[];
}): Promise<Partial<PeerConfig>> {
  const base = await peerConfig;
  const protocolVersions = options?.protocolVersions?.map((version) =>
    version === DtlsVersion.V1_3 || version === "1.3"
      ? DtlsVersion.V1_3
      : DtlsVersion.V1_2,
  );
  return {
    ...base,
    ...(options?.sped ? { sped: true } : {}),
    dtls: {
      ...base.dtls,
      protocolVersions,
      helloRetryRequest: options?.helloRetryRequest,
      ...(options?.keyExchange ? { keyExchange: options.keyExchange } : {}),
      ...(options?.hybridKeyShares
        ? { hybridKeyShares: options.hybridKeyShares }
        : {}),
      ...(options?.cipherSuites
        ? { cipherSuites: options.cipherSuites as CipherSuites[] }
        : {}),
    },
    ...(options?.sendBeforeNomination
      ? { sped: true, warp: { sendBeforeNomination: true } }
      : {}),
  };
}

export const iceLitePeerConfig: Promise<Partial<PeerConfig>> = (async () => {
  const iceLiteInterfaceAddress = getIceLiteInterfaceAddress();
  return {
    ...(await peerConfig),
    iceLite: true,
    iceServers: [],
    iceUseIpv6: false,
    iceInterfaceAddresses: iceLiteInterfaceAddress
      ? { udp4: iceLiteInterfaceAddress }
      : undefined,
    iceFilterStunResponse: iceLiteInterfaceAddress
      ? (_, __, protocol) =>
          protocol.localCandidate?.host === iceLiteInterfaceAddress
      : undefined,
    iceFilterCandidatePair: iceLiteInterfaceAddress
      ? (pair) => pair.localCandidate.host === iceLiteInterfaceAddress
      : undefined,
  };
})();
