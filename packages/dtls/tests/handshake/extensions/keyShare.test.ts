import {
  createClientKeyShare,
  createServerKeyShare,
} from "../../../src/cipher/tls13/keyExchange";
import { KeyShare } from "../../../src/handshake/extensions/keyShare";
import {
  P256,
  rawClientKeyShare,
  rawServerKeyShare,
  X25519,
  X25519MLKEM768,
} from "../../hybrid13";

describe("handshake/extensions key_share with X25519MLKEM768", () => {
  test("client 1216 B and server 1120 B hybrid shares round-trip", () => {
    // Arrange: hybrid + X25519 の 2 share と、それに対する server share
    const hybrid = createClientKeyShare(X25519MLKEM768);
    const x25519 = createClientKeyShare(X25519);
    const server = createServerKeyShare(X25519MLKEM768, hybrid.keyExchange);
    const clientData = rawClientKeyShare([
      { group: hybrid.group, keyExchange: hybrid.keyExchange },
      { group: x25519.group, keyExchange: x25519.keyExchange },
    ]);
    const serverData = rawServerKeyShare({
      group: X25519MLKEM768,
      keyExchange: server.keyExchange,
    });

    // Act: serialize したものを parse し直す
    const parsedClient = KeyShare.fromClientData(clientData);
    const parsedServer = KeyShare.fromServerData(serverData);

    // Assert: グループ・長さ・内容がそのまま戻り、再 serialize で同じバイト列になる
    expect(
      parsedClient.clientShares?.map((s) => [s.group, s.keyExchange.length]),
    ).toEqual([
      [X25519MLKEM768, 1216],
      [X25519, 32],
    ]);
    expect(
      parsedClient.clientShares![0].keyExchange.equals(hybrid.keyExchange),
    ).toBe(true);
    expect(parsedClient.serializeClientData().equals(clientData)).toBe(true);
    expect(parsedServer.serverShare?.group).toBe(X25519MLKEM768);
    expect(parsedServer.serverShare?.keyExchange.length).toBe(1120);
    expect(parsedServer.serializeServerData().equals(serverData)).toBe(true);
  });

  test("HelloRetryRequest selected_group 0x11ec round-trips", () => {
    // Arrange: hybrid を指定する HRR の key_share
    const data =
      KeyShare.forHelloRetryRequest(X25519MLKEM768).serializeServerData();

    // Act: parse する
    const parsed = KeyShare.fromServerData(data);

    // Assert: 2 B の selected_group として読める
    expect(data.length).toBe(2);
    expect(parsed.selectedGroup).toBe(X25519MLKEM768);
  });

  test.each([
    ["client", 1215],
    ["client", 1217],
    ["client", 0],
    ["server", 1119],
    ["server", 1121],
    ["server", 0],
  ] as const)(
    "%s hybrid key_exchange of %i B is illegal_parameter",
    (direction, length) => {
      // Arrange: 長さだけ違う hybrid share
      const entry = {
        group: X25519MLKEM768,
        keyExchange: Buffer.alloc(length, 1),
      };

      // Act / Assert: 方向ごとの期待長と違えば illegal_parameter
      const act =
        direction === "client"
          ? () => KeyShare.fromClientData(rawClientKeyShare([entry]))
          : () => KeyShare.fromServerData(rawServerKeyShare(entry));
      expect(act).toThrow(
        new RegExp(
          `illegal_parameter ${direction} key_exchange length ${length} for group 0x11ec`,
        ),
      );
    },
  );

  test("X25519MLKEM768 key_exchange of the other direction's length is illegal_parameter", () => {
    // Arrange: server 長（1120）の client share と、client 長（1216）の server share
    const clientWithServerLength = rawClientKeyShare([
      { group: X25519MLKEM768, keyExchange: Buffer.alloc(1120, 1) },
    ]);
    const serverWithClientLength = rawServerKeyShare({
      group: X25519MLKEM768,
      keyExchange: Buffer.alloc(1216, 1),
    });

    // Act / Assert: どちらの方向でも取り違えを拒否する
    expect(() => KeyShare.fromClientData(clientWithServerLength)).toThrow(
      /illegal_parameter client key_exchange length 1120 .*expected 1216/,
    );
    expect(() => KeyShare.fromServerData(serverWithClientLength)).toThrow(
      /illegal_parameter server key_exchange length 1216 .*expected 1120/,
    );
  });

  test.each([
    ["X25519", X25519, 32],
    ["P-256", P256, 65],
  ] as const)(
    "%s lengths are unchanged in both directions",
    (_name, group, length) => {
      // Arrange: 従来グループの正しい長さの share（P-256 は 0x04 始まり）
      const keyExchange = Buffer.alloc(length, 4);

      // Act: 両方向で parse する
      const client = KeyShare.fromClientData(
        rawClientKeyShare([{ group, keyExchange }]),
      );
      const server = KeyShare.fromServerData(
        rawServerKeyShare({ group, keyExchange }),
      );

      // Assert: 方向による違いはない
      expect(client.clientShares?.[0].keyExchange.length).toBe(length);
      expect(server.serverShare?.keyExchange.length).toBe(length);
    },
  );
});
