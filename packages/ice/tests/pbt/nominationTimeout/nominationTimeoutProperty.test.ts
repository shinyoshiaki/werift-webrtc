import { expect, test } from "vitest";
import { propertySeeds, seededRandom } from "../../../../pbt/src";
import {
  connectivityCheckLifetimeMs,
  connectivityCheckTransactionOptions,
} from "../../../src/connectivityCheck";
import { createLoopbackCheckPair, dropNominationResponses } from "../../utils";

/**
 * Each unanswered regular nomination costs one UDP lifetime, for up to
 * three transactions regardless of grace. WERIFT_ICE_NOMINATION_TIMEOUT_SEEDS
 * defaults to 4 cases from WERIFT_ICE_NOMINATION_TIMEOUT_SEED (default 1).
 */
const { cases, title, replay } = propertySeeds(
  "WERIFT_ICE_NOMINATION_TIMEOUT",
  {
    seeds: 4,
  },
);

test.each(cases)(
  title("regular nomination exhausts exactly three UDP transactions"),
  async ({ seed }) => {
    // Arrange: ループバックで指名の応答だけを全損させる。
    const random = seededRandom(seed);
    const config = {
      initialMs: random.int(30, 50),
      maxMs: random.int(50, 100),
      retransmissions: random.int(0, 3),
    };
    const lifetime = connectivityCheckLifetimeMs(
      connectivityCheckTransactionOptions({
        transport: "udp",
        load: 1,
        config,
      }),
    );
    const { a, b, close } = await createLoopbackCheckPair({
      nomination: "regular",
      connectivityCheckRto: config,
    });
    try {
      const loss = dropNominationResponses(b, Infinity);
      // Act: 両端の接続を開始し、指名側の失敗までを計測する。
      const started = performance.now();
      void b.connect().catch(() => {});
      await expect(a.connect()).rejects.toThrow("ICE negotiation failed");
      const elapsed = performance.now() - started;

      // Assert: 再送と新規の指名を区別し、既定の 30 秒の grace を待たない。
      expect(loss.dropped.size, replay(seed)).toBe(3);
      expect(elapsed, replay(seed)).toBeGreaterThanOrEqual(3 * lifetime - 15);
      expect(elapsed, replay(seed)).toBeLessThan(3 * lifetime + 1000);
      expect(a.state).toBe("failed");
    } finally {
      await close();
    }
  },
);
