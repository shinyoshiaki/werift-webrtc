import { describe, expect, test } from "vitest";

import { propertySeeds, seededRandom } from "../../../../pbt/src";
import {
  type DtlsPeerAuthentication,
  DtlsVersion,
  RTCDtlsTransport,
  RTCPeerConnection,
  type RTCPeerConnectionConfig,
} from "../../../src";
import {
  hasFingerprint,
  peerAuthenticationConfig,
} from "../../integrate/dtlsPqAuthArrange";

/**
 * `dtls.experimentalPeerAuthentication` (experimental) in the constructor and
 * `setConfiguration()`:
 * - a configuration that cannot run the mode (DTLS 1.2, an ECDSA certificate,
 *   no runtime support, no `max-bundle`, SPED, an unknown name) throws for one
 *   of its defects, and every other one is accepted: nothing continues with
 *   the classic authentication;
 * - an accepted ML-DSA mode offers the certificate that was given or one of
 *   its own, never the process-wide ECDSA one;
 * - the mode can change exactly while the signaling state is stable and no
 *   DTLS transport exists; the same value is always accepted.
 *
 * CI runs `WERIFT_PEER_AUTH_CONFIGURATION_SEEDS` (default 60) seeds from
 * `WERIFT_PEER_AUTH_CONFIGURATION_SEED` (default 1), `_STEPS` (default 8)
 * operations each in the second property.
 */
const { cases, title, steps, seedSelected } = propertySeeds(
  "WERIFT_PEER_AUTH_CONFIGURATION",
  { seeds: 60, steps: 8 },
);
const MODES = [
  "classic",
  "ml-dsa-44",
  "ml-dsa-44-unsigned",
  "sdp-hpke-preferred",
  "sdp-hpke-required",
] as const satisfies readonly DtlsPeerAuthentication[];

/** What the seeds exercised: the property is vacuous without them. */
const coverage: Record<string, number> = {
  accepted: 0,
  "given certificate": 0,
  "changed while stable": 0,
  "refused while pending": 0,
  "refused after a transport": 0,
};
const seen = new Set<string>();

const DEFECTS = {
  versions: /protocolVersions/,
  mlDsaRuntime: /ML-DSA in node:crypto/,
  certificate: /ML-DSA-44 certificates/,
  mlKemRuntime: /ML-KEM-768/,
  bundlePolicy: /max-bundle/,
  sped: /sped/,
  name: /must be one of/,
};

describe("dtls.experimentalPeerAuthentication configuration (property)", () => {
  test.each(cases)(
    title("a configuration throws exactly when it cannot run the mode"),
    async ({ seed }) => {
      // Arrange: 乱数の方式と、方式によっては動かせない設定の組み合わせ
      const random = seededRandom(seed);
      const mode = random.chance(0.05)
        ? ("ml-dsa-65" as never)
        : random.pick(MODES);
      const versions = random.pick([
        [DtlsVersion.V1_3],
        [DtlsVersion.V1_3],
        [DtlsVersion.V1_3, DtlsVersion.V1_2],
        [DtlsVersion.V1_2],
      ]);
      const mlDsaRuntime = !random.chance(0.2);
      const mlKemRuntime = !random.chance(0.2);
      const bundlePolicy = random.chance(0.2) ? "balanced" : "max-bundle";
      const given = random.pick([
        undefined,
        undefined,
        "classic",
        "ml-dsa-44",
      ] as const);
      const shared = random.chance(0.3);
      // SPED は DTLS 1.3 を要求するので、この property が見ない組み合わせは作らない
      const sped = versions.length === 1 && random.chance(0.15);
      const certificate =
        given &&
        (await RTCDtlsTransport.generateCertificate(
          given === "ml-dsa-44" ? given : undefined,
        ));
      const extra: RTCPeerConnectionConfig = {
        bundlePolicy,
        ...(certificate ? { certificates: [certificate] } : {}),
        ...(shared ? { certificateScope: "process" } : {}),
        ...(sped && versions[0] === DtlsVersion.V1_3 ? { sped } : {}),
        dtls: {
          protocolVersions: versions,
          keyExchange: "classic",
          ...(mlDsaRuntime ? {} : { isMlDsa44Supported: () => false }),
          ...(mlKemRuntime ? {} : { isX25519MLKEM768Supported: () => false }),
        },
      };
      const config = peerAuthenticationConfig(mode, extra);

      // Arrange: 期待値。方式ごとに必要なものを、実装とは別に書いた表
      const mlDsa = mode.startsWith("ml-dsa-44");
      const hpke = mode.startsWith("sdp-hpke");
      const defects = Object.entries({
        name: mode === ("ml-dsa-65" as never),
        versions:
          mode === "sdp-hpke-preferred"
            ? !versions.includes(DtlsVersion.V1_3)
            : (mlDsa || hpke) && versions.includes(DtlsVersion.V1_2),
        mlDsaRuntime: mlDsa && !mlDsaRuntime,
        certificate: mlDsa && given === "classic",
        mlKemRuntime: hpke && !mlKemRuntime,
        bundlePolicy: hpke && bundlePolicy !== "max-bundle",
        sped: hpke && !!extra.sped,
      }).flatMap(([name, present]) =>
        present ? [name as keyof typeof DEFECTS] : [],
      );
      for (const defect of defects) seen.add(defect);

      const existing = new RTCPeerConnection(
        peerAuthenticationConfig(undefined, {
          bundlePolicy,
          ...(certificate ? { certificates: [certificate] } : {}),
          ...(shared ? { certificateScope: "process" } : {}),
        }),
      );
      let pc: RTCPeerConnection | undefined;
      try {
        if (defects.length > 0) {
          // Act / Assert: 従来方式で動き出さず、欠陥のどれかを理由に例外になる
          const message = new RegExp(
            defects.map((name) => DEFECTS[name].source).join("|"),
          );
          expect(() => new RTCPeerConnection(config)).toThrow(message);
          expect(() => existing.setConfiguration(config)).toThrow(message);
          return;
        }
        // Act: 欠陥がなければ、構築と設定変更の両方で受理する
        coverage.accepted++;
        pc = new RTCPeerConnection(config);
        existing.setConfiguration(config);

        for (const connection of [pc, existing]) {
          connection.createDataChannel("dc");
          const { sdp } = await connection.createOffer();
          // Assert: required だけが fingerprint を載せない
          expect(hasFingerprint(sdp)).toBe(mode !== "sdp-hpke-required");
          if (!mlDsa) continue;
          if (certificate) {
            // Assert: 渡した ML-DSA の証明書を使う
            coverage["given certificate"]++;
            expect(sdp).toContain(certificate.getFingerprints()[0].value);
          } else {
            // Assert: プロセス共有の ECDSA 証明書は使わない
            const ecdsa = await RTCDtlsTransport.SetupCertificate();
            expect(sdp).not.toContain(ecdsa.getFingerprints()[0].value);
          }
        }
      } finally {
        await Promise.allSettled([pc?.close(), existing.close()]);
      }
    },
  );

  test.each(cases)(
    title("the mode changes only while stable and without a DTLS transport"),
    async ({ seed }) => {
      // Arrange: m-line のない交渉から始める 2 つの接続と、各側の方式の記録
      const random = seededRandom(seed);
      const peers = [0, 1].map(() => {
        const mode = random.pick(MODES);
        return {
          mode: mode as DtlsPeerAuthentication,
          pc: new RTCPeerConnection(peerAuthenticationConfig(mode)),
          hasTransport: false,
        };
      });
      const [a, b] = peers;
      let pending: "none" | "offered" | "received" = "none";
      const log: string[] = [];
      try {
        for (let step = 0; step < steps; step++) {
          // Act: 交渉を 1 段進めるか、DataChannel で transport を作る
          const operation = random.pick([
            "advance",
            "advance",
            "stay",
            "DataChannel",
          ] as const);
          if (operation === "advance") {
            if (pending === "none" && !a.hasTransport && !b.hasTransport) {
              await a.pc.setLocalDescription();
              pending = "offered";
            } else if (pending === "offered") {
              // 方式の違う相手の拒否はこの property の対象ではないので、rollback で戻す
              if (a.mode === b.mode) {
                await b.pc.setRemoteDescription(a.pc.localDescription!);
                pending = "received";
              } else {
                await a.pc.setLocalDescription({ type: "rollback" });
                pending = "none";
              }
            } else if (pending === "received") {
              await b.pc.setLocalDescription();
              await a.pc.setRemoteDescription(b.pc.localDescription!);
              pending = "none";
            }
          } else if (operation === "DataChannel" && random.chance(0.3)) {
            const peer = random.pick(peers);
            // 交渉中の追加は、受けた側の m-line の扱いが絡むので stable に限る
            if (pending === "none") {
              peer.pc.createDataChannel("dc");
              peer.hasTransport = true;
            }
          }
          log.push(`${operation} -> ${pending}`);

          for (const peer of peers) {
            // Act: 方式を変える
            const next = random.pick(MODES);
            const isPending =
              peer === a ? pending !== "none" : pending === "received";
            const change = () =>
              peer.pc.setConfiguration({
                dtls: { experimentalPeerAuthentication: next },
              });
            const label = `${peer.mode} -> ${next}\n${log.join("\n")}`;
            if (next === peer.mode) {
              // Assert: 同じ値の再設定は、いつでも受理する
              expect(change, label).not.toThrow();
            } else if (peer.hasTransport) {
              // Assert: transport を作った後は拒否する
              expect(change, label).toThrow(/cannot be changed/);
              coverage["refused after a transport"]++;
            } else if (isPending) {
              // Assert: 交渉中の鍵を捨てる変更は拒否する
              expect(change, label).toThrow(/cannot be changed while/);
              coverage["refused while pending"]++;
            } else {
              // Assert: それ以外は受理する
              expect(change, label).not.toThrow();
              peer.mode = next;
              coverage["changed while stable"]++;
            }
          }
        }
      } finally {
        await Promise.allSettled(peers.map(({ pc }) => pc.close()));
      }
    },
  );

  // Assert: 欠陥の全種類と、変更を許す場合・拒む場合を実際に通った
  test.skipIf(seedSelected)("the seeds reach every defect and state", () => {
    expect([...seen].sort()).toEqual(Object.keys(DEFECTS).sort());
    for (const [situation, count] of Object.entries(coverage)) {
      expect(count, situation).toBeGreaterThan(0);
    }
  });
});
