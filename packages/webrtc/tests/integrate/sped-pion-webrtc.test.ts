import { existsSync } from "node:fs";

import { DtlsVersion, RTCPeerConnection } from "../../src";
import type { DtlsKeyExchange } from "../../src/transport/dtls-types";
import { waitUntil } from "../utils";
import { recordSentClientHelloSequences } from "./dtlsHybridArrange";
import {
  collectMessages,
  connectWeriftToPion,
  gatheredLocalDescription,
  spawnPionWebrtcSped,
  transportStatsOf,
} from "./warpArrange";

/**
 * werift `sped: true` against a Pion PeerConnection with SPED on
 * (pion/webrtc#3362, built by `tools/pion-webrtc-sped/build.sh`): both ends
 * carry the DTLS 1.3 handshake in ICE Binding, and a DataChannel carries
 * messages both ways, in both offer directions.
 * Opt-in: `npm run test:pion-webrtc-sped` with `WERIFT_PION_WEBRTC_SPED`
 * (path of the built harness). Default `npm test` skips it.
 */
const bin = process.env.WERIFT_PION_WEBRTC_SPED;
if (process.env.WERIFT_PION_WEBRTC_SPED_REQUIRED === "1" && !bin) {
  throw new Error(
    "Pion webrtc SPED opt-in requires WERIFT_PION_WEBRTC_SPED (tools/pion-webrtc-sped/build.sh)",
  );
}
if (bin && !existsSync(bin)) {
  throw new Error(`WERIFT_PION_WEBRTC_SPED does not exist: ${bin}`);
}
const describePion = bin ? describe : describe.skip;

const versionCases = [
  { name: "DTLS 1.3", protocolVersions: [DtlsVersion.V1_3] },
  {
    name: "DTLS [1.3, 1.2]",
    protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
  },
];

const hasSpedOption = (sdp: string | undefined) =>
  /^a=ice-options:(.* )?sped( |$)/m.test(sdp ?? "");

describePion("werift sped: true ↔ Pion SPED (pion/webrtc#3362)", () => {
  test.each(versionCases)(
    "$name: Pion offerer → werift answerer で SPED の DTLS 1.3 handshake と双方向の DataChannel が通る",
    async ({ protocolVersions }) => {
      // Arrange: Pion (SPED) と werift (sped: true)
      const pion = spawnPionWebrtcSped(bin!);
      const werift = new RTCPeerConnection({
        iceServers: [],
        sped: true,
        dtls: { protocolVersions },
      });
      try {
        const opened = new Promise<
          Parameters<NonNullable<typeof werift.ondatachannel>>[0]["channel"]
        >((resolve) => {
          werift.ondatachannel = ({ channel }) => resolve(channel);
        });

        // Act: Pion の offer に werift が answer する
        pion.send({ cmd: "offer" });
        const offer = await pion.next((e) => e.event === "sdp", "offer");
        await werift.setRemoteDescription({ type: "offer", sdp: offer.sdp! });
        await werift.setLocalDescription(await werift.createAnswer());
        const answer = await gatheredLocalDescription(werift);
        pion.send({ cmd: "answer", sdp: answer.sdp });
        const channel = await opened;
        await waitUntil(
          () => channel.readyState === "open",
          "datachannel open",
        );
        await pion.next((e) => e.event === "open", "pion datachannel open");

        // Act: werift → Pion (echo が返る)、Pion → werift
        const received = collectMessages(channel, 2);
        channel.send("from-werift");
        pion.send({ cmd: "send", label: "pion", data: "from-pion" });

        // Assert: 両端が SPED を広告し、双方向に届く
        expect(hasSpedOption(offer.sdp)).toBe(true);
        expect(hasSpedOption(answer.sdp)).toBe(true);
        expect(new Set(await received)).toEqual(
          new Set(["echo:from-werift", "from-pion"]),
        );
        await pion.next(
          (e) => e.event === "message" && e.data === "from-werift",
          "pion received",
        );
        // Assert: werift は SPED で DTLS 1.3 の handshake をした
        const stats = await transportStatsOf(werift);
        expect(stats.tlsVersion).toBe("DTLS 1.3");
        expect(stats.warpSpedState).toBe("active");
      } finally {
        await werift.close();
        await pion.close();
      }
    },
    30_000,
  );

  test.each(versionCases)(
    "$name: werift offerer → Pion answerer で SPED の DTLS 1.3 handshake と双方向の DataChannel が通る",
    async ({ protocolVersions }) => {
      // Arrange: werift (sped: true) と Pion (SPED)
      const pion = spawnPionWebrtcSped(bin!);
      const werift = new RTCPeerConnection({
        iceServers: [],
        sped: true,
        dtls: { protocolVersions },
      });
      try {
        const channel = werift.createDataChannel("werift");

        // Act: werift の offer に Pion が answer する
        await werift.setLocalDescription(await werift.createOffer());
        const offer = await gatheredLocalDescription(werift);
        pion.send({ cmd: "remoteOffer", sdp: offer.sdp });
        const answer = await pion.next((e) => e.event === "sdp", "answer");
        await werift.setRemoteDescription({ type: "answer", sdp: answer.sdp! });
        await waitUntil(
          () => channel.readyState === "open",
          "datachannel open",
        );
        await pion.next((e) => e.event === "open", "pion datachannel open");

        // Act: werift → Pion (echo が返る)、Pion → werift
        const received = collectMessages(channel, 2);
        channel.send("from-werift");
        pion.send({ cmd: "send", label: "werift", data: "from-pion" });

        // Assert: 両端が SPED を広告し、双方向に届く
        expect(hasSpedOption(offer.sdp)).toBe(true);
        expect(hasSpedOption(answer.sdp)).toBe(true);
        expect(new Set(await received)).toEqual(
          new Set(["echo:from-werift", "from-pion"]),
        );
        // Assert: werift は SPED で DTLS 1.3 の handshake をした
        const stats = await transportStatsOf(werift);
        expect(stats.tlsVersion).toBe("DTLS 1.3");
        expect(stats.warpSpedState).toBe("active");
      } finally {
        await werift.close();
        await pion.close();
      }
    },
    30_000,
  );
});

type PionKeyExchangeCase = {
  name: string;
  /** Pion harness environment (tools/pion-webrtc-sped/main.go). */
  pionEnv: Record<string, string>;
  sped: boolean;
  protocolVersions: DtlsVersion[];
  keyExchange: DtlsKeyExchange;
  weriftRole: "client" | "server";
  /** undefined = the connection must fail. */
  expected?: {
    tlsVersion: "DTLS 1.3" | "DTLS 1.2";
    group: "X25519MLKEM768" | "x25519";
    /** message_seq of the werift ClientHellos (werift DTLS client only). */
    clientHellos?: number[];
  };
};

const V13 = [DtlsVersion.V1_3];
const V13_12 = [DtlsVersion.V1_3, DtlsVersion.V1_2];
const roles = ["client", "server"] as const;

/**
 * Pion's DTLS server without SPED always sends a cookie HelloRetryRequest
 * (pion/webrtc skips it only with SPED), so werift sends a second ClientHello
 * (message_seq 1) there; that HelloRetryRequest also asks for the hybrid
 * group when werift's first ClientHello carries only X25519.
 */
const weriftClientHellos = (role: "client" | "server", sped: boolean) =>
  role === "server" ? undefined : sped ? [0] : [0, 1];

/**
 * pion/dtls v4 (DTLS 1.3, X25519MLKEM768 first by default) × werift
 * keyExchange × SPED × DTLS role: the werift ClientHello shapes this ticket
 * changed (X25519-only CH1 + HelloRetryRequest, the two-share CH1 under SPED,
 * the cookie-first CH2) and the shared DTLS 1.2 / 1.3 reassembly, against an
 * independent implementation that fragments its own hybrid ClientHello.
 */
const pionKeyExchangeCases: PionKeyExchangeCase[] = [
  ...[false, true].flatMap((sped) =>
    roles.flatMap((weriftRole) =>
      (["classic", "hybrid-preferred", "hybrid-required"] as const).map(
        (keyExchange): PionKeyExchangeCase => ({
          name: `hybrid-first Pion, ${sped ? "SPED" : "no SPED"}, werift ${keyExchange} DTLS ${weriftRole}`,
          pionEnv: { PION_SPED: sped ? "1" : "0" },
          sped,
          protocolVersions: V13,
          keyExchange,
          weriftRole,
          expected: {
            tlsVersion: "DTLS 1.3",
            group: keyExchange === "classic" ? "x25519" : "X25519MLKEM768",
            clientHellos: weriftClientHellos(weriftRole, sped),
          },
        }),
      ),
    ),
  ),
  ...[false, true].flatMap((sped) =>
    roles.flatMap((weriftRole) => [
      {
        name: `X25519-only Pion, ${sped ? "SPED" : "no SPED"}, werift hybrid-preferred DTLS ${weriftRole}`,
        pionEnv: { PION_SPED: sped ? "1" : "0", PION_CURVES: "x25519" },
        sped,
        protocolVersions: V13,
        keyExchange: "hybrid-preferred" as const,
        weriftRole,
        expected: {
          tlsVersion: "DTLS 1.3" as const,
          group: "x25519" as const,
          clientHellos: weriftClientHellos(weriftRole, sped),
        },
      },
      {
        name: `X25519-only Pion, ${sped ? "SPED" : "no SPED"}, werift hybrid-required DTLS ${weriftRole} fails`,
        pionEnv: { PION_SPED: sped ? "1" : "0", PION_CURVES: "x25519" },
        sped,
        protocolVersions: V13,
        keyExchange: "hybrid-required" as const,
        weriftRole,
      },
    ]),
  ),
  ...roles.flatMap((weriftRole) =>
    (["classic", "hybrid-preferred"] as const).map(
      (keyExchange): PionKeyExchangeCase => ({
        name: `DTLS 1.2-only Pion, werift [1.3, 1.2] ${keyExchange} DTLS ${weriftRole}`,
        pionEnv: { PION_SPED: "0", PION_DTLS_MAX_VERSION: "1.2" },
        sped: false,
        protocolVersions: V13_12,
        keyExchange,
        weriftRole,
        expected: { tlsVersion: "DTLS 1.2", group: "x25519" },
      }),
    ),
  ),
];

describePion(
  "werift keyExchange ↔ Pion DTLS 1.3 / X25519MLKEM768 (pion/dtls v4)",
  () => {
    for (const {
      name,
      pionEnv,
      sped,
      protocolVersions,
      keyExchange,
      weriftRole,
      expected,
    } of pionKeyExchangeCases) {
      test(name, async () => {
        // Arrange: Pion (環境変数で SPED / グループ / 版を指定) と werift
        let hellos:
          | ReturnType<typeof recordSentClientHelloSequences>
          | undefined;
        // Act: 接続する（werift の DataChannel が開くか、接続が失敗するまで）
        const { pion, werift, channel, close } = await connectWeriftToPion({
          bin: bin!,
          pionEnv,
          config: { sped, dtls: { protocolVersions, keyExchange } },
          weriftRole,
          beforeHandshake: (pc) => {
            hellos = recordSentClientHelloSequences(pc);
          },
        });
        try {
          if (!expected) {
            // Assert: hybrid を持たない相手との hybrid-required は接続せず、
            // どちらかの接続が failed になる（Pion は ICE の経路が決まる前に
            // alert を送ることがあり、そのとき werift には届かない）
            expect(channel).toBeUndefined();
            expect(werift.connectionState).not.toBe("connected");
            expect(
              werift.connectionState === "failed" ||
                pion.events.some(
                  (e) => e.event === "state" && e.state === "failed",
                ),
            ).toBe(true);
            return;
          }
          // Act: werift → Pion (echo が返る)、Pion → werift
          expect(channel, "werift DataChannel open").toBeDefined();
          await pion.next((e) => e.event === "open", "pion datachannel open");
          const received = collectMessages(channel!, 2);
          channel!.send("from-werift");
          pion.send({ cmd: "send", label: channel!.label, data: "from-pion" });

          // Assert: 双方向に届き、版・グループ・SPED・ClientHello の形が期待どおり
          expect(new Set(await received)).toEqual(
            new Set(["echo:from-werift", "from-pion"]),
          );
          const stats = await transportStatsOf(werift);
          // SPED の case は SPED が有効（active）。ICE の指名が SPED の完了より先だと
          // 残りを通常の DTLS で運ぶ fallback になることがあり、develop でも起きる
          // ため、ここでは鍵交換の結果だけを確かめる
          expect({
            tlsVersion: stats.tlsVersion,
            group: stats.warpTlsGroup,
            spedEnabled:
              stats.warpSpedState === "active" ||
              stats.warpSpedState === "fallback",
          }).toEqual({
            tlsVersion: expected.tlsVersion,
            group: expected.group,
            spedEnabled: sped,
          });
          if (expected.clientHellos) {
            expect(hellos!.clientHelloSequences()).toEqual(
              expected.clientHellos,
            );
          }
        } finally {
          hellos?.stop();
          await close();
        }
      }, 40_000);
    }
  },
);
