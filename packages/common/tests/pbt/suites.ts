/**
 * The deep property searches of `packages/common` (`npm run pbt:deep`, run
 * by `packages/pbt`'s `runDeepSearch`; options in its `deep.ts`).
 */
import type { DeepSearchConfig } from "../../../pbt/src";

const config: DeepSearchConfig = {
  suites: {
    udpPortRange: {
      file: "tests/pbt/udpPortRange/udpPortRangeProperty.test.ts",
      prefix: "WERIFT_COMMON_UDP_PORT_RANGE",
    },
    ipCheck: {
      file: "tests/pbt/ipCheck/ipCheckProperty.test.ts",
      prefix: "WERIFT_COMMON_IP_CHECK",
    },
  },
};

export default config;
