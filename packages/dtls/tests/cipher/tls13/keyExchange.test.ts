import { prfPreMasterSecret } from "../../../src/cipher/prf";
import {
  assertDtls13KeyShareGroups,
  assertDtls13NamedGroups,
  createClientKeyShare,
  createServerKeyShare,
  deriveClientSharedSecret,
  initialKeyShareGroups,
  isX25519MLKEM768Supported,
  MLKEM768_CIPHERTEXT_LENGTH,
  MLKEM768_ENCAPSULATION_KEY_LENGTH,
} from "../../../src/cipher/tls13/keyExchange";
import {
  groupModes,
  mlKemDecapsulate,
  P256,
  withBadModulus,
  withZeroX25519,
  X25519,
  X25519MLKEM768,
} from "../../hybrid13";

describe("cipher/tls13 key exchange (ECDHE / X25519MLKEM768)", () => {
  test("isX25519MLKEM768Supported reports the ML-KEM-768 runtime support", () => {
    // Act: 実行環境の ML-KEM 対応を判定する
    const supported = isX25519MLKEM768Supported();

    // Assert: CI の Node.js 24 / 26（OpenSSL 3.5+）では対応している
    expect(supported).toBe(true);
  });

  test("X25519MLKEM768 client and server derive the same 64-byte secret, ML-KEM secret first", () => {
    // Arrange: client の key_share を作る
    const client = createClientKeyShare(X25519MLKEM768);

    // Act: server が encapsulate + X25519、client が decapsulate + X25519 する
    const server = createServerKeyShare(X25519MLKEM768, client.keyExchange);
    const clientSecret = deriveClientSharedSecret(client, server.keyExchange);

    // Assert: 鍵長は client 1216 B / server 1120 B、共有秘密は 64 B で一致する
    expect(client.keyExchange.length).toBe(1216);
    expect(server.keyExchange.length).toBe(1120);
    expect(clientSecret.length).toBe(64);
    expect(clientSecret.equals(server.sharedSecret)).toBe(true);

    // Assert: 連結順は ML-KEM 共有秘密 ‖ X25519 共有秘密
    const mlKemSecret = mlKemDecapsulate(
      client.mlKemPrivateKey!,
      server.keyExchange.subarray(0, MLKEM768_CIPHERTEXT_LENGTH),
    );
    const x25519Secret = prfPreMasterSecret(
      server.keyExchange.subarray(MLKEM768_CIPHERTEXT_LENGTH),
      client.ecdhPrivateKey,
      X25519,
    );
    expect(clientSecret.subarray(0, 32).equals(mlKemSecret)).toBe(true);
    expect(clientSecret.subarray(32).equals(x25519Secret)).toBe(true);
    // Assert: client key_exchange の末尾 32 B は client の X25519 公開鍵（DH が一致する）
    const peer = createServerKeyShare(
      X25519,
      client.keyExchange.subarray(MLKEM768_ENCAPSULATION_KEY_LENGTH),
    );
    expect(
      prfPreMasterSecret(
        peer.keyExchange,
        client.ecdhPrivateKey,
        X25519,
      ).equals(peer.sharedSecret),
    ).toBe(true);
  });

  test.each([
    ["X25519", X25519, 32],
    ["P-256", P256, 65],
  ] as const)(
    "%s keeps the plain ECDHE wire and secret",
    (_name, group, keyLength) => {
      // Arrange: 従来グループの client key_share
      const client = createClientKeyShare(group);

      // Act: server / client がそれぞれ共有秘密を導出する
      const server = createServerKeyShare(group, client.keyExchange);
      const clientSecret = deriveClientSharedSecret(client, server.keyExchange);

      // Assert: key_exchange は公開鍵そのもの、共有秘密は抽象化前の ECDH と同じ値
      expect(client.keyExchange.length).toBe(keyLength);
      expect(server.keyExchange.length).toBe(keyLength);
      expect(client.mlKemPrivateKey).toBeUndefined();
      expect(clientSecret.equals(server.sharedSecret)).toBe(true);
      expect(
        clientSecret.equals(
          prfPreMasterSecret(server.keyExchange, client.ecdhPrivateKey, group),
        ),
      ).toBe(true);
    },
  );

  test("each client key_share gets a fresh ML-KEM key pair", () => {
    // Act: 同じグループの key_share を 2 回作る
    const a = createClientKeyShare(X25519MLKEM768);
    const b = createClientKeyShare(X25519MLKEM768);

    // Assert: encapsulation key も X25519 も再利用されない
    expect(a.keyExchange.equals(b.keyExchange)).toBe(false);
    expect(
      a.keyExchange
        .subarray(0, MLKEM768_ENCAPSULATION_KEY_LENGTH)
        .equals(b.keyExchange.subarray(0, MLKEM768_ENCAPSULATION_KEY_LENGTH)),
    ).toBe(false);
  });

  test("the server rejects an encapsulation key that fails the modulus check", () => {
    // Arrange: 先頭係数が q 以上の encapsulation key
    const client = createClientKeyShare(X25519MLKEM768);
    const bad = withBadModulus(client.keyExchange);

    // Act / Assert: encapsulate せずに illegal_parameter の例外になる
    expect(() => createServerKeyShare(X25519MLKEM768, bad)).toThrow(
      /illegal_parameter: ML-KEM-768 encapsulation key failed the modulus check/,
    );
  });

  test("the server rejects an all-zero X25519 half of a hybrid share", () => {
    // Arrange: X25519 部分が全ゼロ（low-order）の client key_exchange
    const client = createClientKeyShare(X25519MLKEM768);
    const bad = withZeroX25519(client.keyExchange);

    // Act / Assert: 既存の X25519 検査と同じく all-zero で拒否する
    expect(() => createServerKeyShare(X25519MLKEM768, bad)).toThrow(/all-zero/);
  });

  test("the client rejects an all-zero X25519 half of the server share", () => {
    // Arrange: server の key_exchange の X25519 部分を全ゼロにする
    const client = createClientKeyShare(X25519MLKEM768);
    const server = createServerKeyShare(X25519MLKEM768, client.keyExchange);
    const bad = Buffer.from(server.keyExchange);
    bad.fill(0, MLKEM768_CIPHERTEXT_LENGTH);

    // Act / Assert: low-order 点として拒否する
    expect(() => deriveClientSharedSecret(client, bad)).toThrow(/all-zero/);
  });

  test.each([
    ["client share one byte short", "server", 1215],
    ["client share one byte long", "server", 1217],
    ["client share empty", "server", 0],
    ["server-length share sent by a client", "server", 1120],
    ["server share one byte short", "client", 1119],
    ["server share one byte long", "client", 1121],
    ["client-length share sent by a server", "client", 1216],
  ] as const)(
    "a hybrid share of the wrong length is illegal_parameter (%s)",
    (_name, receiver, length) => {
      // Arrange: 指定長の key_exchange
      const client = createClientKeyShare(X25519MLKEM768);
      const keyExchange = Buffer.alloc(length, 1);

      // Act / Assert: 受信側（server なら encapsulate 前、client なら decapsulate 前）で拒否する
      const act =
        receiver === "server"
          ? () => createServerKeyShare(X25519MLKEM768, keyExchange)
          : () => deriveClientSharedSecret(client, keyExchange);
      expect(act).toThrow(/illegal_parameter: X25519MLKEM768 .* length/);
    },
  );

  test("a tampered ciphertext of the right length does not throw and yields a different secret", () => {
    // Arrange: 長さは正しいが ML-KEM ciphertext を改ざんした server share
    const client = createClientKeyShare(X25519MLKEM768);
    const server = createServerKeyShare(X25519MLKEM768, client.keyExchange);
    const tampered = Buffer.from(server.keyExchange);
    tampered[10] ^= 0x01;

    // Act: implicit rejection で decapsulate する
    const clientSecret = deriveClientSharedSecret(client, tampered);

    // Assert: 例外は出ず 64 B を返すが、ML-KEM 部分が server と一致しない（Finished で失敗する）
    expect(clientSecret.length).toBe(64);
    expect(
      clientSecret.subarray(0, 32).equals(server.sharedSecret.subarray(0, 32)),
    ).toBe(false);
    expect(
      clientSecret.subarray(32).equals(server.sharedSecret.subarray(32)),
    ).toBe(true);
  });

  test.each([
    [
      "hybrid preferred → X25519 only (the hybrid group via HelloRetryRequest)",
      groupModes.hybridPreferred,
      undefined,
      [X25519],
    ],
    [
      "hybrid required → hybrid only",
      groupModes.hybridRequired,
      undefined,
      [X25519MLKEM768],
    ],
    [
      "hybrid then P-256 → P-256 only",
      [X25519MLKEM768, P256],
      undefined,
      [P256],
    ],
    ["classic default → X25519 only", groupModes.classic, undefined, [X25519]],
    [
      "X25519 before hybrid → X25519 only",
      [X25519, X25519MLKEM768],
      undefined,
      [X25519],
    ],
    [
      "keyShareGroups [hybrid, X25519] → both shares, in that order",
      groupModes.hybridPreferred,
      [X25519MLKEM768, X25519],
      [X25519MLKEM768, X25519],
    ],
    [
      "keyShareGroups [P-256] → P-256 only",
      groupModes.hybridPreferred,
      [P256],
      [P256],
    ],
  ] as const)(
    "initialKeyShareGroups: %s",
    (_name, groups, keyShareGroups, expected) => {
      // Act
      // 最初の ClientHello に載せるグループを決める
      const shares = initialKeyShareGroups(groups, keyShareGroups);

      // Assert
      // hybrid が先頭で従来グループが続くなら従来グループだけ、keyShareGroups があればその値
      expect(shares).toEqual(expected);
    },
  );

  test.each([
    [
      "an empty list",
      [],
      groupModes.hybridPreferred,
      true,
      /keyShareGroups: empty/,
    ],
    [
      "a duplicate group",
      [X25519, X25519],
      groupModes.hybridPreferred,
      true,
      /keyShareGroups: duplicate named group 0x1d/,
    ],
    [
      "a group missing from namedGroups",
      [P256],
      [X25519MLKEM768, X25519],
      true,
      /keyShareGroups: 0x17 is not in namedGroups/,
    ],
    [
      "the hybrid group with the default namedGroups",
      [X25519MLKEM768],
      undefined,
      true,
      /keyShareGroups: 0x11ec is not in namedGroups/,
    ],
    [
      "the hybrid group on a runtime without ML-KEM",
      [X25519MLKEM768],
      groupModes.hybridPreferred,
      false,
      /X25519MLKEM768 \(0x11ec\) needs ML-KEM-768/,
    ],
  ] as const)(
    "assertDtls13KeyShareGroups rejects %s",
    (_name, keyShareGroups, namedGroups, supported, error) => {
      // Act / Assert
      // 構築時の検証で明示エラーになる
      expect(() =>
        assertDtls13KeyShareGroups(
          keyShareGroups,
          namedGroups,
          () => supported,
        ),
      ).toThrow(error);
    },
  );

  test.each([
    ["the default namedGroups reversed", [P256, X25519], undefined],
    [
      "X25519 before the hybrid group of hybrid-preferred",
      [X25519, X25519MLKEM768],
      groupModes.hybridPreferred,
    ],
  ] as const)(
    "assertDtls13KeyShareGroups rejects key shares out of namedGroups order (%s)",
    (_name, keyShareGroups, namedGroups) => {
      // Act / Assert
      // supported_groups (namedGroups) と逆順の key_share は RFC 8446 §4.2.8 違反なので構築時に例外
      expect(() =>
        assertDtls13KeyShareGroups(keyShareGroups, namedGroups, () => true),
      ).toThrow(
        /keyShareGroups: 0x[0-9a-f]+ comes before 0x[0-9a-f]+ in namedGroups/,
      );
    },
  );

  test.each([
    [
      "non-contiguous (hybrid, P-256)",
      [X25519MLKEM768, P256],
      groupModes.hybridPreferred,
    ],
    [
      "contiguous (hybrid, X25519)",
      [X25519MLKEM768, X25519],
      groupModes.hybridPreferred,
    ],
    ["a single later group (P-256)", [P256], undefined],
  ] as const)(
    "assertDtls13KeyShareGroups accepts a subsequence of namedGroups in its order: %s",
    (_name, keyShareGroups, namedGroups) => {
      // Act / Assert
      // namedGroups と同じ順序の部分列なら、間が空いていても通る
      expect(() =>
        assertDtls13KeyShareGroups(keyShareGroups, namedGroups, () => true),
      ).not.toThrow();
    },
  );

  test("assertDtls13NamedGroups rejects X25519MLKEM768 on a runtime without ML-KEM", () => {
    // Arrange: ML-KEM 非対応のランタイムを模擬する検出関数
    const unsupported = () => false;

    // Act / Assert: hybrid を含むと明示エラー、従来グループだけなら通る
    expect(() =>
      assertDtls13NamedGroups(groupModes.hybridPreferred, unsupported),
    ).toThrow(/X25519MLKEM768 \(0x11ec\) needs ML-KEM-768/);
    expect(() =>
      assertDtls13NamedGroups(groupModes.classic, unsupported),
    ).not.toThrow();
  });

  test.each([
    ["unknown group", [X25519, 24], /unsupported DTLS 1.3 named group 0x18/],
    ["duplicate group", [X25519, X25519], /duplicate named group 0x1d/],
  ] as const)(
    "assertDtls13NamedGroups rejects a %s",
    (_name, groups, error) => {
      // Act / Assert: 構築時に明示エラーになる
      expect(() => assertDtls13NamedGroups(groups, () => true)).toThrow(error);
    },
  );
});
