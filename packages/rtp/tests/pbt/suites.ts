/**
 * The deep property searches of `packages/rtp` (`npm run pbt:deep`, run by
 * `packages/pbt`'s `runDeepSearch`; options in its `deep.ts`).
 *
 *   npm run pbt:deep -- --seeds 2000
 */
import type { DeepSearchConfig } from "../../../pbt/src";

const config: DeepSearchConfig = {
  suites: {
    constructorProps: {
      file: "tests/pbt/constructorProps/constructorPropsProperty.test.ts",
      prefix: "WERIFT_RTP_CONSTRUCTOR_PROPS",
    },
    jitterBuffer: {
      file: "tests/pbt/jitterBuffer/jitterBufferProperty.test.ts",
      prefix: "WERIFT_RTP_JITTER",
    },
    keyCache: {
      file: "tests/pbt/keyCache/keyCacheProperty.test.ts",
      prefix: "WERIFT_RTP_KEY_CACHE",
    },
  },
};

export default config;
