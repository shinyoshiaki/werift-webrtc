/**
 * The deep property searches of `native` (`npm run native:pbt:deep`, run by
 * `packages/pbt`'s `runDeepSearch`; options in its `deep.ts`).
 */
import type { DeepSearchConfig } from "../../../packages/pbt/src/deep.ts";

const config: DeepSearchConfig = {
  suites: {
    sctpInterop: {
      file: "tests/pbt/sctpInterop/sctpInteropProperty.test.mts",
      prefix: "WERIFT_NATIVE_SCTP_INTEROP",
    },
    turnAddress: {
      file: "tests/pbt/turnAddress/turnAddressProperty.test.mts",
      prefix: "WERIFT_NATIVE_TURN_ADDRESS",
    },
    turnStream: {
      file: "tests/pbt/turnStream/turnStreamProperty.test.mts",
      prefix: "WERIFT_NATIVE_TURN_STREAM",
    },
    turnNodeHost: {
      file: "tests/pbt/turnNodeHost/turnNodeHostProperty.test.mts",
      prefix: "WERIFT_NATIVE_TURN_NODE_HOST",
    },
  },
};

export default config;
