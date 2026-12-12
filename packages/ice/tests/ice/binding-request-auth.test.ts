import { setTimeout } from "node:timers/promises";
import { afterEach, describe, expect, test } from "vitest";

import type { Connection } from "../../src/ice";
import { classes, methods } from "../../src/stun/const";
import { parseMessage } from "../../src/stun/message";
import {
  collectDatagrams,
  createConnectedPair,
  createThirdPartySocket,
  expectDataFlows,
  forgedBindingRequest,
  iceStateSnapshot,
} from "../utils";

/**
 * RFC 8445 §7.3: an incoming Binding Request is authenticated (USERNAME
 * `localUfrag:remoteUfrag` of a known generation, MESSAGE-INTEGRITY with that
 * generation's password) before it can draw a response, switch the role, add
 * a peer-reflexive candidate or pair, or count as an authenticated path.
 * Without SPED the agent used to answer and act on unauthenticated checks:
 * a third party that knew only a host candidate's port could move the
 * selected pair to its own socket.
 */
describe("ICE Binding Request の認証", () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    await Promise.allSettled(cleanups.splice(0).map((cleanup) => cleanup()));
  });
  const track = (...connections: Connection[]) =>
    cleanups.push(() => Promise.all(connections.map((c) => c.close())));
  const connected = async () => {
    const { a, b } = await createConnectedPair();
    track(a, b);
    return { a, b };
  };
  const thirdParty = async (
    ...args: Parameters<typeof createThirdPartySocket>
  ) => {
    const socket = await createThirdPartySocket(...args);
    cleanups.push(socket.close);
    return socket;
  };

  test("認証なしの Binding Request を中継しても、controlling 側の選択中のペアは第三者のソケットへ移らない (SEC-01)", async () => {
    // Arrange: 接続済みの offer 側 a と、a のポートだけを知り STUN を b へ中継する第三者
    const { a, b } = await connected();
    const before = iceStateSnapshot(a);
    const attacker = await thirdParty(a, { relayTo: b });

    // Act: USERNAME="x"、PRIORITY=0xffffffff、MESSAGE-INTEGRITY なしの要求を 1 個送り、
    // triggered check と応答が中継される時間を待つ
    await attacker.send(forgedBindingRequest());
    await setTimeout(3000);

    // Assert: 選択中のペアも prflx candidate も変わらず、a は第三者へ何も送らない
    expect(a.nominated?.remoteAddr).toEqual(before.selectedRemote);
    expect(a.nominated?.remoteAddr).not.toEqual(attacker.address);
    expect(iceStateSnapshot(a)).toEqual(before);
    expect(attacker.fromVictim).toHaveLength(0);
    // Assert: 正規の経路でデータが届き続ける
    await expectDataFlows(a, b, "after-forged-check");
  });

  test.each([
    {
      name: "正しい USERNAME で MESSAGE-INTEGRITY がない",
      request: (a: Connection, b: Connection) =>
        forgedBindingRequest({
          username: `${a.localUsername}:${b.localUsername}`,
        }),
    },
    {
      name: "正しい USERNAME で間違ったパスワードで署名した",
      request: (a: Connection, b: Connection) =>
        forgedBindingRequest({
          username: `${a.localUsername}:${b.localUsername}`,
          sign: Buffer.from("wrong-password-wrong-pw", "utf8"),
        }),
    },
    {
      name: "USERNAME に ':' がない（正しいパスワードで署名）",
      request: (a: Connection) =>
        forgedBindingRequest({
          username: a.localUsername,
          sign: Buffer.from(a.localPassword, "utf8"),
        }),
    },
    {
      name: "未知の ufrag 宛て（現在のパスワードで署名）",
      request: (a: Connection, b: Connection) =>
        forgedBindingRequest({
          username: `zzzz:${b.localUsername}`,
          sign: Buffer.from(a.localPassword, "utf8"),
        }),
    },
  ])(
    "$name Binding Request には応答せず、candidate・ペア・early check も増やさない",
    async ({ request }) => {
      // Arrange: 接続済みのペアと、a のポートへ送る第三者のソケット
      const { a, b } = await connected();
      const before = iceStateSnapshot(a);
      const sender = await thirdParty(a);

      // Act: 認証できない要求を送る
      await sender.send(request(a, b));
      await setTimeout(300);

      // Assert: 応答も triggered check もなく、状態は変わらない
      expect(sender.fromVictim).toHaveLength(0);
      expect(iceStateSnapshot(a)).toEqual(before);
    },
  );

  test("未認証の ICE-CONTROLLING / ICE-CONTROLLED では役割が変わらず、487 も返さない (SEC-19)", async () => {
    // Arrange: controlling の a、controlled の b と、それぞれのポートへ送る第三者
    const { a, b } = await connected();
    const toA = await thirdParty(a);
    const toB = await thirdParty(b);

    // Act: 最大の tie-breaker で役割の衝突を起こす未署名の要求を送る
    await toA.send(
      forgedBindingRequest({
        username: `${a.localUsername}:${b.localUsername}`,
        attributes: [["ICE-CONTROLLING", 2n ** 64n - 1n]],
      }),
    );
    await toB.send(
      forgedBindingRequest({
        username: `${b.localUsername}:${a.localUsername}`,
        attributes: [["ICE-CONTROLLED", 2n ** 64n - 1n]],
      }),
    );
    await setTimeout(300);

    // Assert: 役割はそのままで、どちらも第三者へ応答しない
    expect(a.iceControlling).toBe(true);
    expect(b.iceControlling).toBe(false);
    expect(toA.fromVictim).toHaveLength(0);
    expect(toB.fromVictim).toHaveLength(0);
  });

  test("Binding 以外のメソッドの要求には署名付きのエラー応答を返さない (SEC-19)", async () => {
    // Arrange
    const { a, b } = await connected();
    const sender = await thirdParty(a);

    // Act: 正しい USERNAME と署名を付けた Allocate 要求を送る
    await sender.send(
      forgedBindingRequest({
        method: methods.ALLOCATE,
        username: `${a.localUsername}:${b.localUsername}`,
        sign: Buffer.from(a.localPassword, "utf8"),
      }),
    );
    await setTimeout(300);

    // Assert: 何も返さない
    expect(sender.fromVictim).toHaveLength(0);
  });

  test("未認証の要求を送った第三者のアドレスからの DTLS は認証済みの経路として扱われない (SEC-10)", async () => {
    // Arrange: a が受け取るデータグラムの文脈を記録する
    const { a } = await connected();
    const datagrams = collectDatagrams(a);
    const sender = await thirdParty(a);

    // Act: 未認証の要求の後に、同じソケットから DTLS の alert に見えるレコードを送る
    await sender.send(forgedBindingRequest());
    await setTimeout(100);
    const fakeAlert = Buffer.from([
      0x15, 0xfe, 0xfd, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 2, 40,
    ]);
    const dtlsSent = a.onData.watch(() => true, 2000);
    await sender.send(fakeAlert);
    await dtlsSent;

    // Assert: そのデータグラムには認証済みのペアが付かない
    const fromSender = datagrams.filter(
      (ctx) => ctx.source[1] === sender.address[1],
    );
    expect(fromSender).toHaveLength(1);
    expect(fromSender[0].authenticated).toBe(false);
  });

  test("正しい USERNAME とパスワードで署名した第三者のソケットからの要求には従来どおり署名付きで応答する", async () => {
    // Arrange
    const { a, b } = await connected();
    const sender = await thirdParty(a);

    // Act: 認証情報を知る相手として要求を送る
    await sender.send(
      forgedBindingRequest({
        username: `${a.localUsername}:${b.localUsername}`,
        sign: Buffer.from(a.localPassword, "utf8"),
      }),
    );
    await setTimeout(300);

    // Assert: a のパスワードで検証できる応答が届く
    const response = sender.fromVictim
      .map((data) => parseMessage(data, Buffer.from(a.localPassword, "utf8")))
      .find((message) => message?.messageClass === classes.RESPONSE);
    expect(response).toBeDefined();
  });
});
