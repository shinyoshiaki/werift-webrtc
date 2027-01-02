/**
 * The deep property searches of `packages/dtls` (`npm run pbt:deep`, run by
 * `packages/pbt`'s `runDeepSearch`; options in its `deep.ts`). Every suite is
 * one property directory of `tests/pbt`, sharded by its seed variables.
 *
 *   npm run pbt:deep                       # every suite
 *   npm run pbt:deep -- --suite handshake --seeds 200
 */
import type { DeepSearchConfig } from "../../../pbt/src";

const config: DeepSearchConfig = {
  // 1 seed あたりの時間が長い順 (実時間の handshake (DTLS 1.2 / 1.3 hybrid)、乱択の Flight3 判定、純粋な規則)。
  suites: {
    constructorProps: {
      file: "tests/pbt/constructorProps/constructorPropsProperty.test.ts",
      prefix: "WERIFT_DTLS_CONSTRUCTOR_PROPS",
    },
    handshake: {
      file: "tests/pbt/handshake/handshakeProperty.test.ts",
      prefix: "WERIFT_DTLS_HANDSHAKE",
      seeds: 200,
    },
    tamper: {
      file: "tests/pbt/tamper/tamperProperty.test.ts",
      prefix: "WERIFT_DTLS_TAMPER",
      seeds: 200,
    },
    hybridHandshake: {
      file: "tests/pbt/hybridHandshake/hybridHandshakeProperty.test.ts",
      prefix: "WERIFT_DTLS_HYBRID_HANDSHAKE",
      seeds: 200,
    },
    peerAuthHandshake: {
      file: "tests/pbt/peerAuthHandshake/peerAuthHandshakeProperty.test.ts",
      prefix: "WERIFT_DTLS_PEER_AUTH",
      seeds: 200,
    },
    peerAuthRejection: {
      file: "tests/pbt/peerAuthRejection/peerAuthRejectionProperty.test.ts",
      prefix: "WERIFT_DTLS_PEER_AUTH_REJECTION",
      seeds: 400,
    },
    peerAuthOptions: {
      file: "tests/pbt/peerAuthOptions/peerAuthOptionsProperty.test.ts",
      prefix: "WERIFT_DTLS_PEER_AUTH_OPTIONS",
    },
    mlDsa: {
      file: "tests/pbt/mlDsa/mlDsaProperty.test.ts",
      prefix: "WERIFT_DTLS_ML_DSA",
    },
    hpke: {
      file: "tests/pbt/hpke/hpkeProperty.test.ts",
      prefix: "WERIFT_DTLS_HPKE",
    },
    helloVerifyRequest: {
      file: "tests/pbt/helloVerifyRequest/helloVerifyRequestProperty.test.ts",
      prefix: "WERIFT_DTLS_HVR",
    },
    externalCookie: {
      file: "tests/pbt/externalCookie/externalCookieProperty.test.ts",
      prefix: "WERIFT_DTLS_EXTERNAL_COOKIE",
    },
    keyShare: {
      file: "tests/pbt/keyShare/keyShareProperty.test.ts",
      prefix: "WERIFT_DTLS_KEY_SHARE",
    },
    preSharedKey: {
      file: "tests/pbt/preSharedKey/preSharedKeyProperty.test.ts",
      prefix: "WERIFT_DTLS_PRE_SHARED_KEY",
    },
    recordPacking: {
      file: "tests/pbt/recordPacking/recordPackingProperty.test.ts",
      prefix: "WERIFT_DTLS_RECORD_PACKING",
    },
    recordAead: {
      file: "tests/pbt/recordAead/recordAeadProperty.test.ts",
      prefix: "WERIFT_DTLS_RECORD_AEAD",
    },
    reAck: {
      file: "tests/pbt/reAck/reAckProperty.test.ts",
      prefix: "WERIFT_DTLS_RE_ACK",
      seeds: 50,
    },
    addressCookiePeerKey: {
      file: "tests/pbt/addressCookiePeerKey/addressCookiePeerKeyProperty.test.ts",
      prefix: "WERIFT_DTLS_ADDRESS_COOKIE_KEY",
    },
    recordSequence: {
      file: "tests/pbt/recordSequence/recordSequenceProperty.test.ts",
      prefix: "WERIFT_DTLS_RECORD_SEQUENCE",
    },
    keyCache: {
      file: "tests/pbt/keyCache/keyCacheProperty.test.ts",
      prefix: "WERIFT_DTLS_KEY_CACHE",
    },
    reassembler: {
      file: "tests/pbt/reassembler/reassemblerProperty.test.ts",
      prefix: "WERIFT_DTLS_REASSEMBLER",
    },
    keyShareGroups: {
      file: "tests/pbt/keyShareGroups/keyShareGroupsProperty.test.ts",
      prefix: "WERIFT_DTLS_KEY_SHARE_GROUPS",
    },
  },
};

export default config;
