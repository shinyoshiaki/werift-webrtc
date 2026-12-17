import { describe, expect, test } from "vitest";
import type { AttributeKey } from "../../src/stun/attributes";
import { classes, methods } from "../../src/stun/const";
import { Message, parseMessage } from "../../src/stun/message";
import {
  credentialRetryDecisionOfChallenge,
  parseNonceSecurityFeatures,
  parsePasswordAlgorithms,
} from "../../src/turn/credential";
import {
  credentialChallengeOf,
  credentialRetryDecisionOf,
  credentialRetryOf,
} from "../../src/turn/credentialMessage";
import {
  appendRawAttributesToUnsignedWire,
  PASSWORD_ALGORITHMS_MD5_ONLY,
  STUN_ATTRIBUTE_TYPES,
  TURN_TEST_REALM,
  turnTestIntegrityKey,
} from "../utils";

function errorResponse(
  errorCode: number,
  attributes: [AttributeKey, unknown][] = [],
) {
  const response = new Message(
    methods.CHANNEL_BIND,
    classes.ERROR,
  ).setAttribute("ERROR-CODE", [errorCode, "error"]);
  for (const [key, value] of attributes) response.setAttribute(key, value);
  return response;
}

const nonce = Buffer.from("nonce-2");
const sha256Only = Buffer.from([0, 2, 0, 0]);
const md5AndSha256 = Buffer.from([0, 1, 0, 0, 0, 2, 0, 0]);
const unauthenticated = { authenticated: false };
const authenticated = { authenticated: true, realm: TURN_TEST_REALM };

describe("parseNonceSecurityFeatures", () => {
  test.each([
    {
      nonce: "plain-nonce",
      expected: undefined,
    },
    {
      nonce: "obMatJos2AAAAxyz",
      expected: { passwordAlgorithms: false, usernameAnonymity: false },
    },
    // RFC 8489 §18.1 (erratum 6290): bit 0 is the least significant bit.
    {
      nonce: "obMatJos2AAABxyz",
      expected: { passwordAlgorithms: true, usernameAnonymity: false },
    },
    {
      nonce: "obMatJos2AAACf//499k954d6OL34oL9FSTvy64sA",
      expected: { passwordAlgorithms: false, usernameAnonymity: true },
    },
    // RFC 8489 §9.2: bit 0 is the most significant bit.
    {
      nonce: "obMatJos2gAAAxyz",
      expected: { passwordAlgorithms: true, usernameAnonymity: false },
    },
    {
      nonce: "obMatJos2QAAAxyz",
      expected: { passwordAlgorithms: false, usernameAnonymity: true },
    },
    {
      nonce: "obMatJos2AA",
      expected: { passwordAlgorithms: true, usernameAnonymity: true },
    },
    {
      nonce: "obMatJos2A*AAxyz",
      expected: { passwordAlgorithms: true, usernameAnonymity: true },
    },
  ])("$nonce", ({ nonce, expected }) => {
    // Act: NONCE の nonce cookie を解析する
    const features = parseNonceSecurityFeatures(Buffer.from(nonce));

    // Assert: cookie の無い NONCE は undefined、不正な feature set は全機能ありとみなす
    expect(features).toEqual(expected);
  });
});

describe("parsePasswordAlgorithms", () => {
  test.each([
    { name: "MD5", value: [0, 1, 0, 0], expected: [[1, []]] },
    {
      name: "MD5×2",
      value: [0, 1, 0, 0, 0, 1, 0, 0],
      expected: [
        [1, []],
        [1, []],
      ],
    },
    { name: "SHA-256", value: [0, 2, 0, 0], expected: [[2, []]] },
    {
      name: "MD5+SHA-256",
      value: [0, 1, 0, 0, 0, 2, 0, 0],
      expected: [
        [1, []],
        [2, []],
      ],
    },
    {
      name: "4 バイト境界まで padding されたパラメータ付き",
      value: [0, 1, 0, 1, 9, 0, 0, 0, 0, 2, 0, 4, 1, 2, 3, 4],
      expected: [
        [1, [9]],
        [2, [1, 2, 3, 4]],
      ],
    },
    { name: "空", value: [], expected: [] },
  ])("$name を解析できる", ({ value, expected }) => {
    // Act: PASSWORD-ALGORITHMS の値を解析する
    const entries = parsePasswordAlgorithms(Buffer.from(value));

    // Assert: algorithm とパラメータの組が順に得られる
    expect(
      entries?.map(({ algorithm, parameters }) => [algorithm, [...parameters]]),
    ).toEqual(expected);
  });

  test.each([
    { name: "長さ 2", value: [0, 1] },
    { name: "len が残りを超える", value: [0, 1, 0, 8, 1, 2, 3, 4] },
    { name: "padding 不足", value: [0, 1, 0, 1, 9] },
    { name: "末尾の余り", value: [0, 1, 0, 0, 0] },
  ])("$name は不正として undefined を返す", ({ value }) => {
    // Act: 不正な PASSWORD-ALGORITHMS の値を解析する
    const entries = parsePasswordAlgorithms(Buffer.from(value));

    // Assert: 途中で切れている/余りがある値は不正とする
    expect(entries).toBeUndefined();
  });
});

describe("credentialRetryOf", () => {
  test("未認証 request への 401 は応答の REALM と NONCE でリトライする", () => {
    // Act: 初回 Allocate への 401 を判定する
    const retry = credentialRetryOf(
      errorResponse(401, [
        ["REALM", TURN_TEST_REALM],
        ["NONCE", nonce],
      ]),
      unauthenticated,
      undefined,
    );

    // Assert: 応答の REALM/NONCE を使う
    expect(retry).toEqual({ realm: TURN_TEST_REALM, nonce });
  });

  test("認証済み request への同じ REALM の 401 はリトライしない", () => {
    // Act: 同じ認証情報で再送することになる 401 を判定する
    const retry = credentialRetryOf(
      errorResponse(401, [
        ["REALM", TURN_TEST_REALM],
        ["NONCE", nonce],
      ]),
      authenticated,
      TURN_TEST_REALM,
    );

    // Assert: RFC 8489 §9.2.5 によりリトライしない
    expect(retry).toBeUndefined();
  });

  test("認証済み request への別 REALM の 401 は新しい REALM でリトライする", () => {
    // Act: REALM が変わった 401 を判定する
    const retry = credentialRetryOf(
      errorResponse(401, [
        ["REALM", "new.realm"],
        ["NONCE", nonce],
      ]),
      authenticated,
      TURN_TEST_REALM,
    );

    // Assert: 新しい REALM でリトライする
    expect(retry).toEqual({ realm: "new.realm", nonce });
  });

  test.each([
    { name: "REALM なし", attributes: [["NONCE", nonce]] },
    {
      name: "同じ REALM",
      attributes: [
        ["REALM", TURN_TEST_REALM],
        ["NONCE", nonce],
      ],
    },
  ] as { name: string; attributes: [AttributeKey, unknown][] }[])(
    "438 ($name) は現在の REALM と新しい NONCE でリトライする",
    ({ attributes }) => {
      // Act: Stale Nonce を判定する
      const retry = credentialRetryOf(
        errorResponse(438, attributes),
        authenticated,
        TURN_TEST_REALM,
      );

      // Assert: REALM は現在の値のまま NONCE だけ更新する
      expect(retry).toEqual({ realm: TURN_TEST_REALM, nonce });
    },
  );

  test.each([
    {
      name: "401/438 以外",
      code: 403,
      attributes: [
        ["REALM", "new.realm"],
        ["NONCE", nonce],
      ],
      currentRealm: TURN_TEST_REALM,
    },
    {
      name: "NONCE なしの 401",
      code: 401,
      attributes: [["REALM", "new.realm"]],
      currentRealm: TURN_TEST_REALM,
    },
    {
      name: "REALM なしの 401",
      code: 401,
      attributes: [["NONCE", nonce]],
      currentRealm: TURN_TEST_REALM,
    },
    {
      name: "現在の REALM が無い 438",
      code: 438,
      attributes: [["NONCE", nonce]],
      currentRealm: undefined,
    },
    {
      name: "別 REALM の 438",
      code: 438,
      attributes: [
        ["REALM", "new.realm"],
        ["NONCE", nonce],
      ],
      currentRealm: TURN_TEST_REALM,
    },
    {
      name: "Password algorithms bit 付き nonce cookie",
      code: 438,
      attributes: [["NONCE", Buffer.from("obMatJos2AAABxyz")]],
      currentRealm: TURN_TEST_REALM,
    },
    {
      name: "Username anonymity bit 付き nonce cookie",
      code: 438,
      attributes: [["NONCE", Buffer.from("obMatJos2AAACxyz")]],
      currentRealm: TURN_TEST_REALM,
    },
    {
      name: "cookie のない NONCE と MD5 のみの PASSWORD-ALGORITHMS を含む同じ REALM の 401",
      code: 401,
      attributes: [
        ["REALM", TURN_TEST_REALM],
        ["NONCE", Buffer.from("plain-nonce")],
        ["PASSWORD-ALGORITHMS", PASSWORD_ALGORITHMS_MD5_ONLY],
      ],
      currentRealm: TURN_TEST_REALM,
    },
  ] as {
    name: string;
    code: number;
    attributes: [AttributeKey, unknown][];
    currentRealm: string | undefined;
  }[])("$name はリトライしない", ({ code, attributes, currentRealm }) => {
    // Act: リトライ条件を満たさないエラーを判定する
    const retry = credentialRetryOf(
      errorResponse(code, attributes),
      authenticated,
      currentRealm,
    );

    // Assert: エラーは最終結果として扱う
    expect(retry).toBeUndefined();
  });
});

const md5: [AttributeKey, unknown] = [
  "PASSWORD-ALGORITHMS",
  PASSWORD_ALGORITHMS_MD5_ONLY,
];
const sha256AndMd5 = Buffer.from([0, 2, 0, 0, 0, 1, 0, 0]);
const unknownAndMd5 = Buffer.from([0x12, 0x34, 0, 0, 0, 1, 0, 0]);
const md5WithParametersAndSha256 = Buffer.from([
  0, 1, 0, 1, 9, 0, 0, 0, 0, 2, 0, 0,
]);

describe("credentialRetryDecisionOf: Security Features (RFC 8489 §9.2.5)", () => {
  test.each([
    {
      name: "cookie のない NONCE と MD5 のみ",
      nonce: "plain-nonce",
      value: PASSWORD_ALGORITHMS_MD5_ONLY,
      algorithm: 1,
    },
    {
      name: "cookie のない NONCE と SHA-256 のみ",
      nonce: "plain-nonce",
      value: sha256Only,
      algorithm: 2,
    },
    {
      name: "Password algorithms bit 付き cookie と SHA-256, MD5 (werift-ice-server)",
      nonce: "obMatJos2gAAAxyz",
      value: sha256AndMd5,
      algorithm: 2,
    },
    {
      name: "Password algorithms bit 付き cookie と MD5, SHA-256",
      nonce: "obMatJos2gAAAxyz",
      value: md5AndSha256,
      algorithm: 1,
    },
    {
      name: "未知の algorithm, MD5",
      nonce: "plain-nonce",
      value: unknownAndMd5,
      algorithm: 1,
    },
    {
      name: "パラメータ付き MD5, SHA-256",
      nonce: "plain-nonce",
      value: md5WithParametersAndSha256,
      algorithm: 2,
    },
    {
      name: "両 feature bit が 0 の cookie と MD5 のみ",
      nonce: "obMatJos2AAAAxyz",
      value: PASSWORD_ALGORITHMS_MD5_ONLY,
      algorithm: 1,
    },
  ])(
    "$name の PASSWORD-ALGORITHMS では最初に対応している algorithm を選ぶ",
    ({ nonce: challengeNonce, value, algorithm }) => {
      // Act: 初回 Allocate への 401 を判定する
      const decision = credentialRetryDecisionOf(
        errorResponse(401, [
          ["REALM", TURN_TEST_REALM],
          ["NONCE", Buffer.from(challengeNonce)],
          ["PASSWORD-ALGORITHMS", value],
        ]),
        unauthenticated,
        undefined,
      );

      // Assert: PASSWORD-ALGORITHMS をそのまま返し、一覧で最初の MD5 / SHA-256 を使ってリトライする
      expect(decision).toEqual({
        retry: {
          realm: TURN_TEST_REALM,
          nonce: Buffer.from(challengeNonce),
          passwordAlgorithm: { passwordAlgorithms: value, algorithm },
        },
      });
    },
  );

  test.each([
    {
      name: "同じ REALM の 438",
      code: 438,
      sent: authenticated,
      currentRealm: TURN_TEST_REALM,
    },
    {
      name: "認証済み request への別 REALM の 401",
      code: 401,
      realm: "new.realm",
      sent: authenticated,
      currentRealm: TURN_TEST_REALM,
    },
  ] as {
    name: string;
    code: number;
    realm?: string;
    sent: { authenticated: boolean; realm?: string };
    currentRealm: string;
  }[])(
    "PASSWORD-ALGORITHMS 付きの $name も REALM の規則に従ってリトライする",
    ({ code, realm = TURN_TEST_REALM, sent, currentRealm }) => {
      // Act: 認証済み request への challenge を判定する
      const decision = credentialRetryDecisionOf(
        errorResponse(code, [["REALM", realm], ["NONCE", nonce], md5]),
        sent,
        currentRealm,
      );

      // Assert: PASSWORD-ALGORITHMS が無い場合と同じ REALM/NONCE に、選んだ algorithm が付く
      expect(decision).toEqual({
        retry: {
          realm,
          nonce,
          passwordAlgorithm: {
            passwordAlgorithms: PASSWORD_ALGORITHMS_MD5_ONLY,
            algorithm: 1,
          },
        },
      });
    },
  );

  test.each([
    { name: "PASSWORD-ALGORITHM", value: Buffer.from([0, 2, 0, 0]) },
    { name: "USERHASH", value: Buffer.alloc(32, 1) },
  ])("challenge の $name は意味を持たないので無視する", ({ name, value }) => {
    // Act: request 用の属性を含む 401 を判定する
    const decision = credentialRetryDecisionOf(
      errorResponse(401, [
        ["REALM", TURN_TEST_REALM],
        ["NONCE", nonce],
        md5,
        [name as AttributeKey, value],
      ]),
      unauthenticated,
      undefined,
    );

    // Assert: PASSWORD-ALGORITHMS だけで algorithm を選ぶ
    expect(decision).toEqual({
      retry: {
        realm: TURN_TEST_REALM,
        nonce,
        passwordAlgorithm: {
          passwordAlgorithms: PASSWORD_ALGORITHMS_MD5_ONLY,
          algorithm: 1,
        },
      },
    });
  });

  test.each([
    {
      name: "Password algorithms bit 付き cookie で PASSWORD-ALGORITHMS なし",
      attributes: [["NONCE", Buffer.from("obMatJos2gAAAxyz")]],
      reason:
        "nonce cookie announces password algorithms without PASSWORD-ALGORITHMS",
    },
    {
      name: "Username anonymity bit 付き cookie",
      attributes: [["NONCE", Buffer.from("obMatJos2QAAAxyz")], md5],
      reason: "nonce cookie announces username anonymity",
    },
    {
      name: "不正な feature set の cookie",
      attributes: [["NONCE", Buffer.from("obMatJos2A*AAxyz")], md5],
      reason: "nonce cookie announces username anonymity",
    },
    {
      name: "空の PASSWORD-ALGORITHMS",
      attributes: [
        ["NONCE", nonce],
        ["PASSWORD-ALGORITHMS", Buffer.alloc(0)],
      ],
      reason: "PASSWORD-ALGORITHMS lists no supported algorithm",
    },
    {
      name: "未知の algorithm だけの PASSWORD-ALGORITHMS",
      attributes: [
        ["NONCE", nonce],
        ["PASSWORD-ALGORITHMS", Buffer.from([0x12, 0x34, 0, 0])],
      ],
      reason: "PASSWORD-ALGORITHMS lists no supported algorithm",
    },
    {
      name: "パラメータ付き MD5 だけの PASSWORD-ALGORITHMS",
      attributes: [
        ["NONCE", nonce],
        ["PASSWORD-ALGORITHMS", Buffer.from([0, 1, 0, 1, 9, 0, 0, 0])],
      ],
      reason: "PASSWORD-ALGORITHMS lists no supported algorithm",
    },
    {
      name: "長さ不正の PASSWORD-ALGORITHMS",
      attributes: [
        ["NONCE", nonce],
        ["PASSWORD-ALGORITHMS", Buffer.from([0, 1])],
      ],
      reason: "malformed PASSWORD-ALGORITHMS",
    },
  ] as {
    name: string;
    attributes: [AttributeKey, unknown][];
    reason: string;
  }[])("$name ではリトライしない理由を返す", ({ attributes, reason }) => {
    // Act: リトライできない challenge を判定する
    const decision = credentialRetryDecisionOf(
      errorResponse(401, [["REALM", TURN_TEST_REALM], ...attributes]),
      unauthenticated,
      undefined,
    );

    // Assert: debug ログに出す理由が得られる
    expect(decision).toEqual({ reason });
  });

  test.each([
    {
      name: "SHA-256 の後に MD5 の PASSWORD-ALGORITHMS",
      base: [["NONCE", nonce]],
      attributes: [
        [STUN_ATTRIBUTE_TYPES["PASSWORD-ALGORITHMS"], sha256Only],
        [
          STUN_ATTRIBUTE_TYPES["PASSWORD-ALGORITHMS"],
          PASSWORD_ALGORITHMS_MD5_ONLY,
        ],
      ],
      reason: "duplicate PASSWORD-ALGORITHMS",
    },
    {
      name: "MD5 のみの PASSWORD-ALGORITHMS の重複",
      base: [["NONCE", nonce]],
      attributes: [
        [
          STUN_ATTRIBUTE_TYPES["PASSWORD-ALGORITHMS"],
          PASSWORD_ALGORITHMS_MD5_ONLY,
        ],
        [
          STUN_ATTRIBUTE_TYPES["PASSWORD-ALGORITHMS"],
          PASSWORD_ALGORITHMS_MD5_ONLY,
        ],
      ],
      reason: "duplicate PASSWORD-ALGORITHMS",
    },
    {
      name: "cookie 付きの後に cookie のない NONCE",
      attributes: [
        [STUN_ATTRIBUTE_TYPES.NONCE, Buffer.from("obMatJos2gAAAxyz")],
        [STUN_ATTRIBUTE_TYPES.NONCE, nonce],
      ],
      reason: "duplicate NONCE",
    },
  ] as {
    name: string;
    base?: [AttributeKey, unknown][];
    attributes: [number, Buffer][];
    reason: string;
  }[])(
    "ワイヤ上の $name はリトライしない",
    ({ base = [], attributes, reason }) => {
      // Arrange: Message.setAttribute では上書きされる重複属性をワイヤに直接並べる
      const bytes = appendRawAttributesToUnsignedWire(
        errorResponse(401, [["REALM", TURN_TEST_REALM], ...base]).bytes,
        attributes,
      );
      const response = parseMessage(bytes);

      // Act: 受信した challenge を判定する
      const decision = credentialRetryDecisionOf(
        response!,
        unauthenticated,
        undefined,
      );

      // Assert: 最後の値だけを見ずに重複を拒否し、理由を返す
      expect(decision).toEqual({ reason });
    },
  );
});

describe("credentialRetryDecisionOfChallenge", () => {
  test("未認証 request への 401 は challenge の REALM と NONCE でリトライする", () => {
    // Act: Message を介さずに、属性値だけで 401 を判定する
    const decision = credentialRetryDecisionOfChallenge(
      {
        errorCode: 401,
        nonce,
        nonceCount: 1,
        realm: TURN_TEST_REALM,
        passwordAlgorithmsCount: 0,
      },
      unauthenticated,
      undefined,
    );

    // Assert: challenge の REALM / NONCE を使い、password algorithm は交渉しない
    expect(decision).toEqual({
      retry: { realm: TURN_TEST_REALM, nonce, passwordAlgorithm: undefined },
    });
  });

  test("REALM のない 438 は現在の REALM と新しい NONCE でリトライする", () => {
    // Act: 属性値だけで Stale Nonce を判定する
    const decision = credentialRetryDecisionOfChallenge(
      { errorCode: 438, nonce, nonceCount: 1, passwordAlgorithmsCount: 0 },
      authenticated,
      TURN_TEST_REALM,
    );

    // Assert: REALM は現在の値のまま NONCE だけ更新する
    expect(decision).toEqual({
      retry: { realm: TURN_TEST_REALM, nonce, passwordAlgorithm: undefined },
    });
  });

  test("PASSWORD-ALGORITHMS の最初に対応している algorithm を選ぶ", () => {
    // Act: SHA-256 → MD5 の順の PASSWORD-ALGORITHMS を持つ 401 を判定する
    const passwordAlgorithms = Buffer.from([0, 2, 0, 0, 0, 1, 0, 0]);
    const decision = credentialRetryDecisionOfChallenge(
      {
        errorCode: 401,
        nonce,
        nonceCount: 1,
        realm: TURN_TEST_REALM,
        passwordAlgorithms,
        passwordAlgorithmsCount: 1,
      },
      unauthenticated,
      undefined,
    );

    // Assert: SHA-256 を選び、PASSWORD-ALGORITHMS はそのまま返す
    expect(decision).toEqual({
      retry: {
        realm: TURN_TEST_REALM,
        nonce,
        passwordAlgorithm: { passwordAlgorithms, algorithm: 2 },
      },
    });
  });

  test.each([
    {
      name: "ERROR-CODE なし",
      challenge: { nonce, nonceCount: 1, passwordAlgorithmsCount: 0 },
      reason: "error code undefined is not 401 or 438",
    },
    {
      name: "空の NONCE の 438",
      challenge: {
        errorCode: 438,
        nonce: Buffer.alloc(0),
        nonceCount: 1,
        passwordAlgorithmsCount: 0,
      },
      reason: "no NONCE",
    },
    {
      name: "ワイヤ上で 2 個の NONCE",
      challenge: {
        errorCode: 401,
        nonce,
        nonceCount: 2,
        realm: "new.realm",
        passwordAlgorithmsCount: 0,
      },
      reason: "duplicate NONCE",
    },
    {
      name: "ワイヤ上で 2 個の PASSWORD-ALGORITHMS",
      challenge: {
        errorCode: 401,
        nonce,
        nonceCount: 1,
        realm: "new.realm",
        passwordAlgorithms: PASSWORD_ALGORITHMS_MD5_ONLY,
        passwordAlgorithmsCount: 2,
      },
      reason: "duplicate PASSWORD-ALGORITHMS",
    },
    {
      name: "別 REALM の 438",
      challenge: {
        errorCode: 438,
        nonce,
        nonceCount: 1,
        realm: "other.realm",
        passwordAlgorithmsCount: 0,
      },
      reason: "438 with another REALM",
    },
  ])("$name はリトライしない理由を返す", ({ challenge, reason }) => {
    // Act: リトライ条件を満たさない challenge を判定する
    const decision = credentialRetryDecisionOfChallenge(
      challenge,
      authenticated,
      TURN_TEST_REALM,
    );

    // Assert: エラーは最終結果として扱い、理由を返す
    expect(decision).toEqual({ reason });
  });
});

describe("credentialChallengeOf", () => {
  test("エラー応答から ERROR-CODE / NONCE / REALM / PASSWORD-ALGORITHMS とワイヤ上の個数を取り出す", () => {
    // Act: 全属性を持つ 401 応答を読む
    const challenge = credentialChallengeOf(
      errorResponse(401, [
        ["REALM", TURN_TEST_REALM],
        ["NONCE", nonce],
        ["PASSWORD-ALGORITHMS", sha256Only],
      ]),
    );

    // Assert: 判定に使う値がそのまま入る
    expect(challenge).toEqual({
      errorCode: 401,
      nonce,
      nonceCount: 1,
      realm: TURN_TEST_REALM,
      passwordAlgorithms: sha256Only,
      passwordAlgorithmsCount: 1,
    });
  });

  test("ない属性は undefined、個数は 0 になる", () => {
    // Act: ERROR-CODE だけの 438 応答を読む
    const challenge = credentialChallengeOf(errorResponse(438));

    // Assert: NONCE / REALM / PASSWORD-ALGORITHMS は undefined
    expect(challenge).toEqual({
      errorCode: 438,
      nonce: undefined,
      nonceCount: 0,
      realm: undefined,
      passwordAlgorithms: undefined,
      passwordAlgorithmsCount: 0,
    });
  });

  test("ワイヤ上で重複した NONCE を数える", () => {
    // Arrange: Message.setAttribute では上書きされる重複 NONCE をワイヤに直接並べる
    const response = parseMessage(
      appendRawAttributesToUnsignedWire(
        errorResponse(401, [["REALM", TURN_TEST_REALM]]).bytes,
        [
          [STUN_ATTRIBUTE_TYPES.NONCE, nonce],
          [STUN_ATTRIBUTE_TYPES.NONCE, Buffer.from("nonce-3")],
        ],
      ),
    );

    // Act: 受信した応答を読む
    const challenge = credentialChallengeOf(response!);

    // Assert: 個数は 2 になり、純粋関数側で重複として拒否できる
    expect(challenge.nonceCount).toBe(2);
  });
});

describe("re-signing a signed request", () => {
  test("既存の MESSAGE-INTEGRITY/FINGERPRINT を除いて再署名すると検証を通る", () => {
    // Arrange: 古い NONCE で署名済みの request
    const key = turnTestIntegrityKey();
    const request = new Message(methods.CHANNEL_BIND, classes.REQUEST)
      .setAttribute("CHANNEL-NUMBER", 0x4000)
      .setAttribute("NONCE", Buffer.from("nonce-1"))
      .addMessageIntegrity(key)
      .addFingerprint();

    // Act: transactionId と NONCE を変え、古い署名を除いて再署名する
    request.transactionId = Buffer.alloc(12, 1);
    request
      .removeAttribute("MESSAGE-INTEGRITY")
      .removeAttribute("FINGERPRINT")
      .setAttribute("NONCE", nonce)
      .addMessageIntegrity(key)
      .addFingerprint();

    // Assert: 正しい鍵で MESSAGE-INTEGRITY と FINGERPRINT が検証でき、署名は末尾にある
    const parsed = parseMessage(request.bytes, key);
    expect(parsed?.getAttributeValue("NONCE")).toEqual(nonce);
    expect(request.attributesKeys).toEqual([
      "CHANNEL-NUMBER",
      "NONCE",
      "MESSAGE-INTEGRITY",
      "FINGERPRINT",
    ]);
  });

  test("古い署名を残したまま再署名すると検証に失敗する", () => {
    // Arrange: 古い NONCE で署名済みの request
    const key = turnTestIntegrityKey();
    const request = new Message(methods.CHANNEL_BIND, classes.REQUEST)
      .setAttribute("NONCE", Buffer.from("nonce-1"))
      .addMessageIntegrity(key)
      .addFingerprint();

    // Act: 古い署名の上から再署名する(修正前の挙動)
    request.transactionId = Buffer.alloc(12, 1);
    request
      .setAttribute("NONCE", nonce)
      .addMessageIntegrity(key)
      .addFingerprint();

    // Assert: MESSAGE-INTEGRITY が不正になる
    expect(parseMessage(request.bytes, key)).toBeUndefined();
  });
});
