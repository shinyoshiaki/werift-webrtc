import { describe, expect, test } from "vitest";

import { CandidatePair } from "../../src/iceBase";
import {
  ConsentMockProtocol,
  createConnectedPair,
  createConsentCandidate,
  expectDataFlows,
} from "../utils";

/** 型は readonly だが、型のない利用者は書き換えられる。 */
const overwrite = (addr: readonly [string, number]) => {
  const writable = addr as [string, number];
  writable[0] = "192.0.2.99";
  writable[1] = 9;
};

describe("CandidatePair.remoteAddr", () => {
  test("writing to a returned remoteAddr does not change the pair's next remoteAddr", () => {
    // Arrange: 相手候補が 192.0.2.2:5000 の pair
    const pair = new CandidatePair(
      new ConsentMockProtocol(),
      createConsentCandidate("192.0.2.2", 5000),
      true,
    );

    // Act: 返された配列の host と port を書き換える
    overwrite(pair.remoteAddr);

    // Assert: 次に読む値も相手候補も元のまま
    expect(pair.remoteAddr).toEqual(["192.0.2.2", 5000]);
    expect(pair.remoteCandidate.host).toBe("192.0.2.2");
    expect(pair.remoteCandidate.port).toBe(5000);
  });

  test("remoteAddr follows a changed remote candidate", () => {
    // Arrange: 一度 remoteAddr を読んだ pair
    const remote = createConsentCandidate("192.0.2.2", 5000);
    const pair = new CandidatePair(new ConsentMockProtocol(), remote, true);
    expect(pair.remoteAddr).toEqual(["192.0.2.2", 5000]);

    // Act: 相手候補の host と port を変える
    remote.host = "192.0.2.3";
    remote.port = 5001;

    // Assert: 新しい値を返す
    expect(pair.remoteAddr).toEqual(["192.0.2.3", 5001]);
  });

  test("agents connect and exchange data although filterCandidatePair writes to pair.remoteAddr", async () => {
    // Arrange: 渡された pair の remoteAddr を書き換えてから許可する filter
    const filtered: CandidatePair[] = [];
    const filterCandidatePair = (pair: CandidatePair) => {
      filtered.push(pair);
      overwrite(pair.remoteAddr);
      return true;
    };

    // Act: 両方の agent がその filter を使って接続する
    const { a, b } = await createConnectedPair(
      { filterCandidatePair },
      { filterCandidatePair },
    );

    // Assert: filter は呼ばれ、接続とデータの送受信は成功する
    try {
      expect(filtered.length).toBeGreaterThan(0);
      await expectDataFlows(a, b, "a to b");
      await expectDataFlows(b, a, "b to a");
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });
});
