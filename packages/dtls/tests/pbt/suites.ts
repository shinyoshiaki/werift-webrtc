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
  // 1 seed あたりの時間が長い順 (実時間の handshake、乱択の Flight3 判定、純粋な規則)。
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
    helloVerifyRequest: {
      file: "tests/pbt/helloVerifyRequest/helloVerifyRequestProperty.test.ts",
      prefix: "WERIFT_DTLS_HVR",
    },
    recordPacking: {
      file: "tests/pbt/recordPacking/recordPackingProperty.test.ts",
      prefix: "WERIFT_DTLS_RECORD_PACKING",
    },
    addressCookiePeerKey: {
      file: "tests/pbt/addressCookiePeerKey/addressCookiePeerKeyProperty.test.ts",
      prefix: "WERIFT_DTLS_ADDRESS_COOKIE_KEY",
    },
    recordSequence: {
      file: "tests/pbt/recordSequence/recordSequenceProperty.test.ts",
      prefix: "WERIFT_DTLS_RECORD_SEQUENCE",
    },
  },
};

export default config;
