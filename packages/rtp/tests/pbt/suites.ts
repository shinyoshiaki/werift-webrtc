/**
 * The deep property searches of `packages/rtp` (`npm run pbt:deep`, run by
 * `packages/pbt`'s `runDeepSearch`; options in its `deep.ts`).
 *
 *   jitterBuffer        tests/pbt/jitterBuffer/jitterBufferProperty.test.ts
 *   headerExtensionForm tests/pbt/headerExtensionForm/headerExtensionFormProperty.test.ts
 *                       (send header extension form and appbits, serialize / deSerialize round trip,
 *                       round trip of received extension blocks)
 *   packetOracle        tests/pbt/packetOracle/packetOracleProperty.test.ts
 *                       (getBit, uint32Add, crc32c, replay window and SRTP decryption against the
 *                       implementations they replaced)
 *   receptionReport     tests/pbt/receptionReport/receptionReportProperty.test.ts
 *                       (report blocks of RR / SR, signed 24-bit cumulative loss)
 *   srtp                tests/pbt/srtp/srtpProperty.test.ts
 *   srtpRollover        tests/pbt/srtpRollover/rolloverProperty.test.ts
 *                       (jumps and wraps against the packet indexes really sent)
 *
 *   npm run pbt:deep -- --seeds 2000
 */
import type { DeepSearchConfig } from "../../../pbt/src";

const config: DeepSearchConfig = {
  suites: {
    bufferKey: {
      file: "tests/pbt/bufferKey/bufferKeyProperty.test.ts",
      prefix: "WERIFT_RTP_BUFFER_KEY",
    },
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
    packetOracle: {
      file: "tests/pbt/packetOracle/packetOracleProperty.test.ts",
      prefix: "WERIFT_RTP_PACKET_ORACLE",
    },
    headerExtensionForm: {
      file: "tests/pbt/headerExtensionForm/headerExtensionFormProperty.test.ts",
      prefix: "WERIFT_RTP_EXTENSION_FORM",
    },
    receptionReport: {
      file: "tests/pbt/receptionReport/receptionReportProperty.test.ts",
      prefix: "WERIFT_RTP_RECEPTION_REPORT",
    },
    srtp: {
      file: "tests/pbt/srtp/srtpProperty.test.ts",
      prefix: "WERIFT_RTP_SRTP",
    },
    srtpRollover: {
      file: "tests/pbt/srtpRollover/rolloverProperty.test.ts",
      prefix: "WERIFT_RTP_ROLLOVER",
    },
  },
};

export default config;
