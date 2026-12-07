import { describe, expect, test } from "vitest";

import { HybridNamedGroup, NamedCurveAlgorithm } from "../../../dtls/src";
import { dtlsSpedKeyShareGroups } from "../../src/transport/dtls-types";

/**
 * The DTLS client's first ClientHello key shares over SPED
 * (src/transport/dtls-types.ts `dtlsSpedKeyShareGroups`).
 */
describe("dtlsSpedKeyShareGroups", () => {
  test.each([["sped"], ["googspedv1"], ["goog-sped-v1"]])(
    "hybrid-preferred sends the hybrid and X25519 shares to a peer advertising %s",
    (token) => {
      // Act: SPED を広告する ICE option を受けた hybrid-preferred の client の share を決める
      const groups = dtlsSpedKeyShareGroups("hybrid-preferred", [
        "trickle",
        token,
      ]);

      // Assert: HelloRetryRequest を省くため、supported_groups の順に 2 share を送る
      expect(groups).toEqual([
        HybridNamedGroup.X25519MLKEM768,
        NamedCurveAlgorithm.x25519_29,
      ]);
    },
  );

  test.each([
    [
      "hybrid-preferred without a SPED advertisement",
      "hybrid-preferred",
      ["trickle"],
    ],
    ["hybrid-required", "hybrid-required", ["sped"]],
    ["classic", "classic", ["sped"]],
    ["the default key exchange", undefined, ["sped"]],
  ] as const)(
    "%s keeps the DTLS default key shares",
    (_name, mode, options) => {
      // Act: SPED の広告がない、または hybrid-preferred 以外の場合の share を決める
      const groups = dtlsSpedKeyShareGroups(mode, options);

      // Assert: 既定（hybrid-preferred は X25519 の share だけ）のまま変えない
      expect(groups).toBeUndefined();
    },
  );
});
