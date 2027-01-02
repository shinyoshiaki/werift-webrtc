import { afterEach, describe, expect, test, vi } from "vitest";

import { atFirstSelection } from "../../../ice/tests/utils";
import { nextMessage, waitOpen, waitRemoteChannel } from "../issue/815.helpers";
import {
  CLIENT_SIDES,
  connectionOf,
  createPeers,
  dtlsOf,
  negotiate,
} from "../issue/926.helpers";

/** Ta: the check slot connect() waits between two connectivity checks. */
const CHECK_SLOT_MS = 20;

const slots = vi.hoisted(() => ({ frozen: false }));

// Once `slots.frozen` is set, a check slot never ends by itself: only its
// signal ends the wait. What still waits for a slot then hangs, so the test
// needs no time threshold.
vi.mock("node:timers/promises", async (importOriginal) => {
  // hoist-imports-allow: mock factory needs the original module
  const original =
    await importOriginal<typeof import("node:timers/promises")>();
  const sleep = async <T>(
    ms?: number,
    value?: T,
    options?: { signal?: AbortSignal },
  ) => {
    const result = await original.setTimeout(ms, value, options);
    if (ms !== CHECK_SLOT_MS || !slots.frozen) return result;
    return new Promise<T>((_, reject) => {
      const abort = () => reject(options!.signal!.reason);
      if (options?.signal?.aborted) abort();
      else options?.signal?.addEventListener("abort", abort, { once: true });
    });
  };
  return { ...original, default: original, setTimeout: sleep };
});

describe("DTLS starts once ICE selected a pair (SPED off)", () => {
  afterEach(() => {
    slots.frozen = false;
  });

  test.each(CLIENT_SIDES)(
    "DTLS client = $clientSide: the DataChannel opens although no check slot ends after the selection",
    async ({ answerSetup }) => {
      // Arrange: 両側が pair を選択した時点から、check の待機時間が満了しないようにする。
      const { offerer, answerer, close } = createPeers();
      const channel = offerer.createDataChannel("after-selection");
      const remote = waitRemoteChannel(answerer, "after-selection");
      const selected: string[] = [];

      try {
        // Act: 接続する。
        await negotiate(offerer, answerer, {
          answerSetup,
          beforeConnect: () => {
            const peers = { offerer, answerer };
            const selections = Object.entries(peers).map(([name, pc]) => {
              const start = vi.spyOn(dtlsOf(pc), "start");
              return atFirstSelection(connectionOf(pc), () => {
                // Assert: DTLS は選択より前には始まっていない。
                expect(start).not.toHaveBeenCalled();
                selected.push(name);
                if (selected.length === 2) slots.frozen = true;
              });
            });
            void Promise.all(selections);
          },
        });
        await waitOpen(channel);

        // Assert: 両側の選択後に待機を止めた状態で、DataChannel が開いてメッセージが届く。
        expect(slots.frozen).toBe(true);
        const received = nextMessage(await remote);
        channel.send("ping");
        expect(String(await received)).toBe("ping");
      } finally {
        await close();
      }
    },
  );
});
