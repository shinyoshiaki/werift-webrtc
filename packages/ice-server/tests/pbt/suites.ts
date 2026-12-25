/**
 * The deep property searches of `packages/ice-server` (`npm run pbt:deep`, run
 * by `packages/pbt`'s `runDeepSearch`; options in its `deep.ts`).
 */
import type { DeepSearchConfig } from "../../../pbt/src";

const config: DeepSearchConfig = {
  suites: {
    ipText: {
      file: "tests/pbt/ipText/ipTextProperty.test.ts",
      prefix: "WERIFT_ICE_SERVER_IP_TEXT",
    },
  },
};

export default config;
