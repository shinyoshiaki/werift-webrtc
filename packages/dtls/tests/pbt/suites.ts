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
    helloVerifyRequest: {
      file: "tests/pbt/helloVerifyRequest/helloVerifyRequestProperty.test.ts",
      prefix: "WERIFT_DTLS_HVR",
    },
    dualCookiePromotion: {
      file: "tests/pbt/dualCookiePromotion/dualCookiePromotionProperty.test.ts",
      prefix: "WERIFT_DTLS_DUAL_COOKIE_PROMOTION",
    },
    strictServerPromotion: {
      file: "tests/pbt/strictServerPromotion/strictServerPromotionProperty.test.ts",
      prefix: "WERIFT_DTLS_STRICT_SERVER_PROMOTION",
      seeds: 30,
    },
    lenientServerPromotion: {
      file: "tests/pbt/lenientServerPromotion/lenientServerPromotionProperty.test.ts",
      prefix: "WERIFT_DTLS_LENIENT_SERVER_PROMOTION",
    },
    lenientServerE2e: {
      file: "tests/pbt/lenientServerPromotion/lenientServerE2eProperty.test.ts",
      prefix: "WERIFT_DTLS_LENIENT_SERVER_E2E",
      seeds: 30,
    },
    keyShare: {
      file: "tests/pbt/keyShare/keyShareProperty.test.ts",
      prefix: "WERIFT_DTLS_KEY_SHARE",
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
