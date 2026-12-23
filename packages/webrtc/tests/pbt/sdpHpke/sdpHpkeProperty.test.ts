import { describe, expect, test } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import { SessionDescription } from "../../../src/sdp";
import {
  type SdpHpkeKeys,
  SdpHpkeSession,
} from "../../../src/transport/sdp-hpke";

/**
 * The SDP HPKE exchange (`transport/sdp-hpke.ts`, experimental) between two
 * sessions while a signaling intermediary edits the `a=hpke` lines:
 * - untouched lines give both sides the same PSK and mirrored SRTP keys;
 * - edited lines either are rejected or give different keys, so the DTLS
 *   binder or SRTP authentication fails; they never give a shared key;
 * - a `required` session never settles without keys, and a `preferred` one
 *   settles without keys only on a description that has a fingerprint;
 * - keys are handed over once;
 * - in any order of offers, answers that are never applied, rollbacks and
 *   exchanges, every key is handed over or overwritten by `close()`.
 *
 * CI runs `WERIFT_SDP_HPKE_SEEDS` (default 100) seeds from
 * `WERIFT_SDP_HPKE_SEED` (default 1), `_STEPS` (default 4) exchanges each.
 */
const sdpOf = (hpke: string[], fingerprint: boolean, port = 9) =>
  [
    "v=0",
    "o=- 1 0 IN IP4 0.0.0.0",
    "s=-",
    "t=0 0",
    "a=group:BUNDLE 0",
    ...hpke.map((line) => `a=hpke:${line}`),
    `m=application ${port} UDP/DTLS/SCTP webrtc-datachannel`,
    "c=IN IP4 0.0.0.0",
    "a=ice-ufrag:abcd",
    "a=ice-pwd:abcdefghijklmnopqrstuv",
    ...(fingerprint
      ? [`a=fingerprint:sha-256 ${Array(32).fill("AB").join(":")}`]
      : []),
    "a=setup:actpass",
    "a=mid:0",
    "a=sctp-port:5000",
    "",
  ].join("\r\n");

const description = (hpke: string[], fingerprint = true, port = 9) =>
  SessionDescription.parse(sdpOf(hpke, fingerprint, port));

const buffersOf = ({ psk, srtp }: SdpHpkeKeys) => [
  psk.key,
  ...(srtp
    ? [srtp.localKey, srtp.localSalt, srtp.remoteKey, srtp.remoteSalt]
    : []),
];

const isErased = (key: Buffer) => key.every((byte) => byte === 0);

/** The secrets a session holds between two calls. */
type HeldSecrets = {
  offered?: { key: { share?: { ecdhPrivateKey: Buffer } } };
  opened?: { keys?: SdpHpkeKeys };
  prepared?: { keys: SdpHpkeKeys };
};

const hasFingerprint = (sdp: SessionDescription) =>
  sdp.media.some((media) => media.dtlsParams?.fingerprints.length);

/** One edit of the `a=hpke` values; it may leave them as they are. */
function edit(lines: string[], random: SeededRandom): string[] {
  const result = [...lines];
  const index = random.int(0, Math.max(0, result.length - 1));
  switch (random.int(0, 6)) {
    case 0:
      return [];
    case 1:
      result.splice(index, 1);
      return result;
    case 2:
      return [...result, result[index] ?? "existing"];
    case 3:
      return result.reverse();
    case 4: {
      // 1 文字だけ変える
      const line = result[index] ?? "pk";
      const at = random.int(0, line.length - 1);
      const char = random.pick(["A", "B", "/", "1", " "]);
      result[index] = line.slice(0, at) + char + line.slice(at + 1);
      return result;
    }
    case 5: {
      // 空白区切りの要素を 1 つ落とす
      const words = (result[index] ?? "").split(" ");
      words.splice(random.int(0, words.length - 1), 1);
      result[index] = words.join(" ");
      return result;
    }
    default:
      return result;
  }
}

const mirrored = (a: SdpHpkeKeys, b: SdpHpkeKeys) =>
  !a.srtp || !b.srtp
    ? a.srtp === b.srtp
    : a.srtp.profile === b.srtp.profile &&
      a.srtp.localKey.equals(b.srtp.remoteKey) &&
      a.srtp.localSalt.equals(b.srtp.remoteSalt) &&
      a.srtp.remoteKey.equals(b.srtp.localKey) &&
      a.srtp.remoteSalt.equals(b.srtp.localSalt);

describe("SDP HPKE exchange (property)", propertyOptions(), () => {
  const { cases, title, steps, seedSelected } = propertySeeds(
    "WERIFT_SDP_HPKE",
    {
      seeds: 100,
      steps: 4,
    },
  );

  test.each(cases)(
    title("edited a=hpke lines never give both sides the same keys"),
    ({ seed }) => {
      const random = seededRandom(seed);
      for (let step = 0; step < steps; step++) {
        // Arrange: 方式の組み合わせと、経路上の改変
        const offererRequired = random.chance(0.5);
        const answererRequired = random.chance(0.5);
        const offerer = new SdpHpkeSession(offererRequired);
        const answerer = new SdpHpkeSession(answererRequired);
        const offer = description([]);
        offerer.describeOffer(offer);
        offerer.assertLocalOffer(offer);
        const offerLines = random.chance(0.5)
          ? edit(offer.hpke, random)
          : [...offer.hpke];

        // Act: answerer が offer を適用し、answer を作る
        let answerKeys: SdpHpkeKeys | undefined;
        const answer = description([]);
        try {
          const received = description(offerLines, !offererRequired);
          answerer.assertRemoteOffer(received);
          answerer.describeAnswer(answer, received);
          answerer.assertLocalAnswer(answer, received);
          answerKeys = answerer.commitLocalAnswer(answer);
        } catch {
          // Assert: 改変のない offer は拒否しない
          expect(offerLines).not.toEqual(offer.hpke);
          continue;
        }

        // Assert: required は鍵なしで確定しない。鍵を使う answer に fingerprint はない
        if (answererRequired) expect(answerKeys).toBeDefined();
        expect(!hasFingerprint(answer)).toBe(answerKeys !== undefined);
        // Assert: 鍵は 1 回だけ渡す
        expect(answerer.commitLocalAnswer(answer)).toBeUndefined();

        // Act: offerer が (改変された) answer を適用する
        const answerLines = random.chance(0.5)
          ? edit(answer.hpke, random)
          : [...answer.hpke];
        const untouched =
          offerLines.join("\n") === offer.hpke.join("\n") &&
          answerLines.join("\n") === answer.hpke.join("\n");
        const received = description(
          answerLines,
          Boolean(hasFingerprint(answer)),
        );
        let offerKeys: SdpHpkeKeys | undefined;
        try {
          offerer.openRemoteAnswer(received);
          offerKeys = offerer.commitRemoteAnswer(received);
        } catch {
          expect(untouched).toBe(false);
          continue;
        }

        // Assert: 鍵なしで確定するのは preferred で、fingerprint が残るときだけ
        if (!offerKeys) {
          expect(offererRequired).toBe(false);
          expect(hasFingerprint(received)).toBeTruthy();
          continue;
        }
        expect(offerer.commitRemoteAnswer(received)).toBeUndefined();

        // Assert: 無改変なら同じ鍵、改変が通っても PSK か SRTP 鍵が食い違う
        const agreed =
          answerKeys !== undefined &&
          offerKeys.psk.key.equals(answerKeys.psk.key) &&
          mirrored(offerKeys, answerKeys);
        const reordered =
          [...offerLines].sort().join("\n") ===
            [...offer.hpke].sort().join("\n") &&
          [...answerLines].sort().join("\n") ===
            [...answer.hpke].sort().join("\n");
        if (untouched) expect(agreed).toBe(true);
        if (agreed) expect(reordered).toBe(true);
      }
    },
  );

  /** What the seeds exercised: the property is vacuous without them. */
  const coverage = { handedOver: 0, answerUnused: 0, openedUnused: 0 };

  test.each(cases)(
    title("every key is handed over or erased by close()"),
    ({ seed }) => {
      // Arrange: 2 つの session と、作られた秘密の記録
      const random = seededRandom(seed);
      const mode = random.chance(0.5);
      const sides = [0, 1].map(() => ({
        session: new SdpHpkeSession(mode),
        offer: undefined as SessionDescription | undefined,
        answer: undefined as SessionDescription | undefined,
        opened: undefined as SessionDescription | undefined,
      }));
      const prepared = new Set<SdpHpkeKeys>();
      const opened = new Set<SdpHpkeKeys>();
      const privateKeys = new Set<Buffer>();
      const handedOver = new Set<SdpHpkeKeys>();
      const log: string[] = [];
      const record = () => {
        for (const { session } of sides) {
          const held = session as unknown as HeldSecrets;
          if (held.prepared) prepared.add(held.prepared.keys);
          if (held.opened?.keys) opened.add(held.opened.keys);
          const share = held.offered?.key.share;
          if (share) privateKeys.add(share.ecdhPrivateKey);
        }
      };

      // Act: offer / answer の作成・検査・適用を、適用しないまま次へ進むことも含めて行う
      for (let i = 0; i < steps * 10; i++) {
        const [a, b] = random.chance(0.5) ? sides : [sides[1], sides[0]];
        const operation = random.pick([
          "offer",
          "answer",
          "applyLocal",
          "open",
          "applyRemote",
        ] as const);
        log.push(`${sides.indexOf(a)} ${operation}`);
        try {
          if (operation === "offer") {
            a.offer = description([]);
            a.session.describeOffer(a.offer);
          } else if (operation === "answer" && b.offer) {
            // 受理する m-line のない answer は、確立した鍵交換を終わらせる
            const answer = description([], true, random.chance(0.2) ? 0 : 9);
            a.session.assertRemoteOffer(description(b.offer.hpke));
            a.session.describeAnswer(answer, b.offer);
            a.answer = answer;
          } else if (operation === "applyLocal" && a.answer) {
            const keys = a.session.commitLocalAnswer(a.answer);
            if (keys) handedOver.add(keys);
          } else if (operation === "open" && b.answer) {
            a.session.openRemoteAnswer(b.answer);
            a.opened = b.answer;
          } else if (operation === "applyRemote" && a.opened) {
            const keys = a.session.commitRemoteAnswer(a.opened);
            a.opened = undefined;
            if (keys) handedOver.add(keys);
          }
        } catch {
          // 順序の合わない記述の拒否は、この性質の対象外
        }
        record();
      }
      for (const { session } of sides) session.close();

      // Assert: 渡していない鍵と KEM の秘密鍵は、すべて 0 で上書きされている
      for (const keys of [...prepared, ...opened]) {
        const erased = buffersOf(keys).map(isErased);
        expect(erased, log.join("\n")).toEqual(
          erased.map(() => !handedOver.has(keys)),
        );
      }
      expect([...privateKeys].every(isErased), log.join("\n")).toBe(true);
      coverage.handedOver += handedOver.size;
      const unused = (keys: SdpHpkeKeys) => !handedOver.has(keys);
      coverage.answerUnused += [...prepared].filter(unused).length;
      coverage.openedUnused += [...opened].filter(unused).length;
    },
  );

  // Assert: 渡した鍵、使われなかった answer の鍵、適用しなかった鍵がどれも現れた
  test.skipIf(seedSelected)("the seeds reach every fate of a key", () => {
    for (const [fate, count] of Object.entries(coverage)) {
      expect(count, fate).toBeGreaterThan(0);
    }
  });
});
