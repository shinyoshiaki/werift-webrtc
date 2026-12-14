import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import {
  type PeerIdentityMode,
  resolveAddressCookiePeerKey,
} from "../../../src/peer";

/**
 * The peer key a DTLS 1.3 address-validation cookie is bound to, for any
 * identity mode and any pair of source / association keys a seed draws: under
 * `authenticated-single-peer` (ICE) it is one key whatever the UDP 5-tuple;
 * otherwise it is the source address of the datagram, or the association's
 * key when the source is unknown. The fixed row is the literal case.
 *
 * CI runs `WERIFT_DTLS_ADDRESS_COOKIE_KEY_SEEDS` (default 200) seeds from
 * `WERIFT_DTLS_ADDRESS_COOKIE_KEY_SEED` (default 1). Pure, so no retry.
 */
describe(
  "address-validation cookie peer key (property)",
  propertyOptions(),
  () => {
    const { cases, seedSelected, title } = propertySeeds(
      "WERIFT_DTLS_ADDRESS_COOKIE_KEY",
      { seeds: 200 },
    );
    const coverage = { ice: 0, source: 0, association: 0 };

    test.each(cases)(
      title(
        "ICE では 5-tuple によらず 1 つの key、それ以外は送信元、送信元が不明なら association の key",
      ),
      ({ seed }) => {
        // Arrange
        const rng = seededRandom(seed);
        const address = () =>
          `192.0.2.${rng.int(1, 255)}:${rng.int(1024, 65536)}`;
        const mode = rng.pick<PeerIdentityMode>([
          "authenticated-single-peer",
          "datagram-address",
          "unpinned",
        ]);
        const source = rng.pick([address(), "unknown", undefined]);
        const association = address();

        // Act
        const key = resolveAddressCookiePeerKey(mode, source, association);

        // Assert
        if (mode === "authenticated-single-peer") {
          coverage.ice++;
          expect(key).toBe(
            resolveAddressCookiePeerKey(mode, address(), address()),
          );
        } else if (source && source !== "unknown") {
          coverage.source++;
          expect(key).toBe(source);
        } else {
          coverage.association++;
          expect(key).toBe(association);
        }
      },
    );

    test.skipIf(seedSelected)("seeds drew every branch", () => {
      // Assert: ICE、送信元、association の key のすべてを調べた
      expect(coverage.ice).toBeGreaterThan(0);
      expect(coverage.source).toBeGreaterThan(0);
      expect(coverage.association).toBeGreaterThan(0);
    });

    test("address-validation cookie は transport identity に応じた peer key を使う", () => {
      // Act: ICE で 5-tuple が変わる前後と、直接 UDP の key を選ぶ
      const icePeerKey = resolveAddressCookiePeerKey(
        "authenticated-single-peer",
        "192.0.2.1:4000",
        "192.0.2.1:4000",
      );
      const migratedIcePeerKey = resolveAddressCookiePeerKey(
        "authenticated-single-peer",
        "192.0.2.2:5000",
        "192.0.2.2:5000",
      );
      const datagramPeerKey = resolveAddressCookiePeerKey(
        "datagram-address",
        "192.0.2.1:4000",
        "192.0.2.1:4000",
      );

      // Assert: ICE は安定した peer identity、直接 UDP は送信元 tuple に結び付く
      expect(icePeerKey).toBe("authenticated-single-peer");
      expect(migratedIcePeerKey).toBe(icePeerKey);
      expect(datagramPeerKey).toBe("192.0.2.1:4000");
    });
  },
);
