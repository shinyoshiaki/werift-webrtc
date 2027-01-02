import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { DtlsVersion } from "../../../src";
import {
  createDtlsClientInternal,
  createDtlsServerInternal,
} from "../../../src/internal";
import {
  type InternalOverrides,
  mlDsaOptions,
  PSK,
  pskOptions,
} from "../../pqAuth13";
import { certificateOptions, PairedTransport } from "../../utils";

/**
 * The constructors of both sides accept the experimental options exactly when
 * they have none of the {@link DEFECTS}: with any non-empty subset of them
 * they throw the message of one of that subset before the handshake.
 *
 * Without a seed variable every subset of up to two defects of both methods
 * runs at least once per 64 seeds. CI runs
 * `WERIFT_DTLS_PEER_AUTH_OPTIONS_SEEDS` (default 64) seeds from
 * `WERIFT_DTLS_PEER_AUTH_OPTIONS_SEED` (default 1).
 */
type Defect = [name: string, change: () => InternalOverrides, message: RegExp];

const VERSION_DEFECTS: Defect[] = [
  [
    "DTLS 1.2 besides 1.3",
    () => ({ protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2] }),
    /V1_3/,
  ],
  [
    "the default protocolVersions",
    () => ({ protocolVersions: undefined }),
    /V1_3/,
  ],
];
const DEFECTS: Record<"ml-dsa-44" | "psk", Defect[]> = {
  "ml-dsa-44": [
    ...VERSION_DEFECTS,
    ["an ECDSA key", () => certificateOptions("ec"), /cannot sign/],
    ["an RSA key", () => certificateOptions("rsa"), /cannot sign/],
    ["an empty scheme list", () => ({ signatureSchemes: [] }), /empty/],
    [
      "an unknown scheme",
      () => ({ signatureSchemes: [0x0905] }),
      /unsupported/,
    ],
    [
      "an external PSK besides ML-DSA",
      () => ({ externalPsk: PSK }),
      /combined/,
    ],
  ],
  psk: [
    ...VERSION_DEFECTS,
    [
      "a short key",
      () => ({ externalPsk: { ...PSK, key: Buffer.alloc(31) } }),
      /32 bytes/,
    ],
    [
      "an empty identity",
      () => ({ externalPsk: { ...PSK, identity: Buffer.alloc(0) } }),
      /identity/,
    ],
    ["certificateRequest", () => ({ certificateRequest: true }), /combined/],
    [
      "signatureSchemes",
      () => ({ signatureSchemes: mlDsaOptions().signatureSchemes }),
      /combined/,
    ],
  ],
};
/** Every (method, subset of at most two defects). */
const SUBSETS = (["ml-dsa-44", "psk"] as const).flatMap((method) => {
  const defects = DEFECTS[method];
  return [
    [],
    ...defects.map((d) => [d]),
    ...defects.flatMap((a, i) => defects.slice(i + 1).map((b) => [a, b])),
  ].map((chosen) => ({ method, chosen: chosen as Defect[] }));
});

describe(
  "experimental peer authentication options (property)",
  propertyOptions(),
  () => {
    const { cases, title } = propertySeeds("WERIFT_DTLS_PEER_AUTH_OPTIONS", {
      seeds: 64,
    });

    test.each(cases)(
      title("the constructors throw exactly for options with a defect"),
      async ({ seed }) => {
        // Arrange: 最初の seed は欠陥 2 つまでの全組み合わせ、以降は任意の部分集合
        const random = seededRandom(seed);
        const { method, chosen } =
          SUBSETS[seed - 1] ??
          (() => {
            const method = random.pick(["ml-dsa-44", "psk"] as const);
            return {
              method,
              chosen: DEFECTS[method].filter(() => random.chance(0.4)),
            };
          })();
        const options = {
          ...(method === "psk" ? pskOptions() : mlDsaOptions()),
          ...Object.assign({}, ...chosen.map(([, change]) => change())),
        };
        const name = `${method}: ${chosen.map(([name]) => name).join(" + ")}`;

        for (const create of [
          createDtlsClientInternal,
          createDtlsServerInternal,
        ]) {
          const construct = () =>
            create({ transport: new PairedTransport(), ...options } as never);
          if (chosen.length === 0) {
            // Act / Assert: 欠陥がなければ作れる
            await construct().close();
            continue;
          }
          // Act / Assert: ハンドシェイク前に、選んだ欠陥のどれかを理由に例外になる
          const reasons = chosen.map(([, , { source }]) => source).join("|");
          expect(construct, name).toThrow(new RegExp(reasons));
        }
      },
    );
  },
);
