/**
 * The deep property searches of `packages/sctp` (`npm run pbt:deep`, run by
 * `packages/pbt`'s `runDeepSearch`; options in its `deep.ts`). Every suite is
 * one property directory of `tests/pbt`, sharded by its seed variables.
 *
 *   npm run pbt:deep                       # every suite
 *   npm run pbt:deep -- --suite congestion --seeds 1000
 */
import type { DeepSearchConfig } from "../../../pbt/src";

const config: DeepSearchConfig = {
  // 1 seed あたりの時間が長い順。
  suites: {
    associationOracle: {
      file: "tests/pbt/associationOracle/associationOracleProperty.test.ts",
      prefix: "WERIFT_SCTP_ASSOCIATION_ORACLE",
    },
    associationOps: {
      file: "tests/pbt/associationOps/associationOpsProperty.test.ts",
      prefix: "WERIFT_SCTP_ASSOCIATION_OPS",
    },
    loss: {
      file: "tests/pbt/loss/lossProperty.test.ts",
      prefix: "WERIFT_SCTP_LOSS",
    },
    reset: {
      file: "tests/pbt/reset/resetProperty.test.ts",
      prefix: "WERIFT_SCTP_RESET",
    },
    congestion: {
      file: "tests/pbt/congestion/congestionProperty.test.ts",
      prefix: "WERIFT_SCTP_CONGESTION",
    },
    setup: {
      file: "tests/pbt/setup/setupProperty.test.ts",
      prefix: "WERIFT_SCTP_SETUP",
    },
    bundleOracle: {
      file: "tests/pbt/bundleOracle/bundleOracleProperty.test.ts",
      prefix: "WERIFT_SCTP_BUNDLE_ORACLE",
    },
    parser: {
      file: "tests/pbt/parser/parserProperty.test.ts",
      prefix: "WERIFT_SCTP_PARSER",
    },
    cookieEcho: {
      file: "tests/pbt/cookieEcho/cookieEchoProperty.test.ts",
      prefix: "WERIFT_SCTP_COOKIE_ECHO",
    },
    retransmitAllowance: {
      file: "tests/pbt/retransmitAllowance/retransmitAllowanceProperty.test.ts",
      prefix: "WERIFT_SCTP_RETRANSMIT_ALLOWANCE",
    },
    sendAccounting: {
      file: "tests/pbt/sendAccounting/sendAccountingProperty.test.ts",
      prefix: "WERIFT_SCTP_SEND_ACCOUNTING",
    },
    receiveOwnership: {
      file: "tests/pbt/receiveOwnership/receiveOwnershipProperty.test.ts",
      prefix: "WERIFT_SCTP_RECEIVE_OWNERSHIP",
    },
    receiveTurn: {
      file: "tests/pbt/receiveTurn/receiveTurnProperty.test.ts",
      prefix: "WERIFT_SCTP_RECEIVE_TURN",
    },
    sendClock: {
      file: "tests/pbt/sendClock/sendClockProperty.test.ts",
      prefix: "WERIFT_SCTP_SEND_CLOCK",
    },
    sendInput: {
      file: "tests/pbt/sendInput/sendInputProperty.test.ts",
      prefix: "WERIFT_SCTP_SEND_INPUT",
    },
    sendLifecycle: {
      file: "tests/pbt/sendLifecycle/sendLifecycleProperty.test.ts",
      prefix: "WERIFT_SCTP_SEND_LIFECYCLE",
    },
    bundle: {
      file: "tests/pbt/bundle/bundleProperty.test.ts",
      prefix: "WERIFT_SCTP_BUNDLE",
      seeds: 5000,
    },
    bookSize: {
      file: "tests/pbt/bookSize/bookSizeProperty.test.ts",
      prefix: "WERIFT_SCTP_BOOK_SIZE",
      seeds: 5000,
    },
  },
};

export default config;
