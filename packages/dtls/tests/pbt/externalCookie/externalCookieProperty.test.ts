import { afterEach, describe, expect, test, vi } from "vitest";

import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { DtlsVersion } from "../../../src";
import { HandshakeType } from "../../../src/handshake/const";
import type { ClientHello } from "../../../src/handshake/message/client/hello";
import type { Address } from "../../../src/imports/common";
import {
  clientHelloDatagram,
  createCookieClientHello,
  createExternalModeServer,
  createListenerCookies,
  externalModeState,
  peerA,
  peerB,
  peerKeyOf,
  wireVersions,
} from "../../e2e/externalHvrListener";
import { build12ClientHello } from "../../fixture";
import { sentHandshakeTypes } from "../../utils";
import {
  type ClientHelloEvent,
  drawFault,
  drawScenario,
  type VerifierFault,
} from "./generator";

/**
 * External cookie mode property of the DTLS 1.2 server
 * (`Options.verifyHelloVerifyCookie`), fed the genuine cookie-bearing
 * ClientHello and its copies (loss / retransmission) mixed in random order
 * with ClientHellos without a cookie, from another source, with a tampered
 * cookie, with other parameters, of another valid handshake from the same
 * source, offering DTLS 1.3, without a common version or not parsing, through
 * `transport.onData` of a DTLS 1.2 only or dual-stack server, to the example
 * verifier or one that often answers with something other than `true` (false,
 * a throw, a Promise, a rejection, 1) and may hand another ClientHello to the
 * server synchronously (always dropped):
 * (a) the server never sends a HelloVerifyRequest; (b) it commits exactly
 * when a verifier call returned `true`, the ClientHello of that call, and
 * pins its source; (c) after the commit the verifier is never called again;
 * only a copy of the committed ClientHello sends anything (the cached Flight4,
 * same server random and key pair); (d) any other ClientHello changes nothing
 * and sends nothing, neither starts DTLS 1.3 nor ends the server; only before
 * the commit, one that selects DTLS 1.3 starts its engine. This holds in every
 * `peerIdentityMode`. The genuine ClientHello still
 * gets the cached Flight4 at the end of every committed handshake.
 *
 * CI runs `WERIFT_DTLS_EXTERNAL_COOKIE_SEEDS` (default 100) seeds from
 * `WERIFT_DTLS_EXTERNAL_COOKIE_SEED` (default 1), with
 * `WERIFT_DTLS_EXTERNAL_COOKIE_STEPS` (default 12) ClientHellos per seed.
 * Retransmission timers are faked, so only delivered ClientHellos send. A
 * failing title prints the replay environment.
 */

/** Let the handshake handler run to its retransmission wait (timers are fake). */
const settle = async () => {
  for (let i = 0; i < 5; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
};

afterEach(() => {
  vi.useRealTimers();
});

describe(
  "DTLS 1.2 server external cookie mode (property)",
  propertyOptions(),
  () => {
    const { cases, replay, title, steps, seedSelected } = propertySeeds(
      "WERIFT_DTLS_EXTERNAL_COOKIE",
      { seeds: 100, steps: 12 },
    );
    const covered = new Set<string>();

    test.each(cases)(
      title(
        "commits only the ClientHello a verifier call returned true for, never asks again, and answers only its copies",
      ),
      async ({ seed }) => {
        // Arrange: 検証器の振る舞いと ClientHello の列を乱数で選び、外部モードのサーバーを用意する
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const random = seededRandom(seed);
        const scenario = drawScenario(random, steps);
        const cookies = createListenerCookies();
        const results: (boolean | VerifierFault)[] = [];
        const { server, transport, calls } = createExternalModeServer({
          cookies,
          options: {
            protocolVersions: scenario.dualStack
              ? [DtlsVersion.V1_3, DtlsVersion.V1_2]
              : [DtlsVersion.V1_2],
            peerIdentityMode: scenario.identityMode,
          },
          verifier: (cookie, context) => {
            if (scenario.nested) deliver(scenario.nested, 1000);
            const honest = cookies.verify(cookie, context);
            const fault =
              scenario.verifier === "unreliable"
                ? drawFault(random)
                : undefined;
            results.push(fault ?? honest);
            switch (fault) {
              case undefined:
                return honest;
              case "false":
                return false;
              case "throw":
                throw new Error("verifier failure");
              case "promise":
                return Promise.resolve(true);
              case "rejection":
                return Promise.reject(new Error("verifier rejection"));
              case "one":
                return 1;
            }
          },
        });
        const singlePeer =
          scenario.identityMode === "authenticated-single-peer";
        const cookieKey = singlePeer
          ? "authenticated-single-peer"
          : peerKeyOf(peerA);
        const genuine = createCookieClientHello(cookies, peerA, {}, cookieKey);
        const genuineRandom = genuine.ch2.random;
        const make = (
          event: ClientHelloEvent,
        ): { hello: ClientHello; peer: Address } => {
          switch (event) {
            case "genuine":
              return { hello: genuine.ch2, peer: peerA };
            case "cookieless":
              return { hello: genuine.ch1, peer: peerA };
            case "otherSource":
              return { hello: genuine.ch2, peer: peerB };
            case "tamperedCookie": {
              const cookie = Buffer.from(genuine.cookie);
              cookie[random.int(0, cookie.length)] ^= random.int(1, 256);
              return {
                hello: build12ClientHello({ random: genuineRandom, cookie }),
                peer: peerA,
              };
            }
            case "otherParameters":
              return {
                hello: build12ClientHello({
                  random: genuineRandom,
                  cookie: genuine.cookie,
                  ems: true,
                }),
                peer: peerA,
              };
            case "otherValidHandshake":
              return {
                hello: createCookieClientHello(cookies, peerA, {}, cookieKey)
                  .ch2,
                peer: peerA,
              };
            case "dtls13Cookieless":
              return {
                hello: build12ClientHello({
                  random: genuineRandom,
                  supportedVersions: wireVersions.dtls13And12,
                }),
                peer: peerA,
              };
            case "dtls13WithCookie":
              return {
                hello: build12ClientHello({
                  random: genuineRandom,
                  cookie: genuine.cookie,
                  supportedVersions: wireVersions.dtls13And12,
                }),
                peer: peerA,
              };
            case "noCommonVersion":
              return {
                hello: build12ClientHello({
                  random: genuineRandom,
                  cookie: genuine.cookie,
                  supportedVersions: wireVersions.unsupported,
                }),
                peer: peerA,
              };
            case "malformed":
              return { hello: genuine.ch2, peer: peerA };
          }
        };
        const deliver = (event: ClientHelloEvent, recordSequence: number) => {
          const { hello, peer } = make(event);
          transport.onData(
            clientHelloDatagram(hello, {
              recordSequence,
              truncate: event === "malformed" ? 60 : 0,
            }),
            peer,
          );
          return { hello, peer };
        };
        const context = `${replay(seed)} ${JSON.stringify(scenario)}`;
        let committedHello: Buffer | undefined;
        let committedCopy: (() => void) | undefined;
        let committedKeys: unknown;
        try {
          for (const [step, event] of scenario.events.entries()) {
            const selects13 =
              scenario.dualStack &&
              (event === "dtls13Cookieless" || event === "dtls13WithCookie");
            if (selects13 && !committedHello && !scenario.dtls13BeforeCommit) {
              continue;
            }
            const before = {
              state: externalModeState(server),
              sent: transport.sent.length,
              calls: calls.length,
            };
            const at = `${context} step=${step} ${event}`;

            // Act: ClientHello を 1 つ渡す
            const { hello, peer } = deliver(event, step + 1);
            await settle();

            const sent = transport.sent.slice(before.sent);
            const state = externalModeState(server);
            // Assert: (a) HelloVerifyRequest は送らない
            expect(
              sentHandshakeTypes(sent).includes(
                HandshakeType.hello_verify_request_3,
              ),
              at,
            ).toBe(false);

            if (committedHello) {
              // Assert: (c) commit 後は検証器を呼ばず、同一の CH2 だけが Flight4 を再送する
              expect(calls.length, at).toBe(before.calls);
              expect(state, at).toEqual(before.state);
              const copy =
                event !== "malformed" &&
                // 認証済みの単一ピアではアドレスは識別に使わない
                (peer === peerA || singlePeer) &&
                hello.serialize().equals(committedHello);
              expect(sent.length > 0, at).toBe(copy);
              if (copy) {
                expect(sentHandshakeTypes(sent), at).toContain(
                  HandshakeType.server_hello_2,
                );
              }
              covered.add(
                `after commit/${event}/${copy ? "resent" : "dropped"}`,
              );
              continue;
            }
            const asked = calls.length - before.calls;
            if (selects13) {
              // Assert: commit 前に DTLS 1.3 を選ぶ ClientHello は検証器を呼ばずにエンジンを起動する
              expect(asked, at).toBe(0);
              expect(state.engine13Started, at).toBe(true);
              expect(state.clientHelloCommitted, at).toBe(false);
              covered.add("before commit/DTLS 1.3 selected");
              return;
            }
            const accepted = asked === 1 && results.at(-1) === true;
            if (accepted) {
              // Assert: (b) true を返した呼び出しの ClientHello を commit し、送信元に pin して Flight4 を送る
              expect(state.clientHelloCommitted, at).toBe(true);
              if (server.peerIdentityMode === "datagram-address") {
                expect(state.pinnedPeer, at).toEqual(peer);
              }
              covered.add(`mode/${scenario.identityMode}`);
              expect(
                state.externallyVerifiedClientHello?.clientHello,
                at,
              ).toEqual(calls.at(-1)?.context.clientHello);
              expect(sentHandshakeTypes(sent), at).toContain(
                HandshakeType.server_hello_2,
              );
              expect(state.engine13Started, at).toBe(false);
              expect(state.tornDown, at).toBe(false);
              if (scenario.nested) covered.add(`nested/${scenario.nested}`);
              committedHello = hello.serialize();
              committedCopy = () =>
                transport.onData(
                  clientHelloDatagram(hello, { recordSequence: 2000 }),
                  peer,
                );
              committedKeys = {
                localRandom: state.localRandom,
                localKeyPair: state.localKeyPair,
              };
              covered.add(`commit/${event}`);
            } else {
              // Assert: (d) 受理されない ClientHello は状態変化も送信もない（cookie なし・解釈不能は検証器も呼ばない）
              const neverAsked =
                event === "cookieless" ||
                event === "dtls13Cookieless" ||
                event === "noCommonVersion" ||
                event === "malformed";
              expect(asked, at).toBe(neverAsked ? 0 : 1);
              expect(sent, at).toEqual([]);
              expect(state, at).toEqual(before.state);
              covered.add(
                `before commit/${event}/${asked === 0 ? "none" : String(results.at(-1))}`,
              );
            }
          }
          if (committedCopy) {
            // Act: 最後に commit した ClientHello をもう一度渡す
            const sent = transport.sent.length;
            const state = externalModeState(server);
            committedCopy();
            await settle();

            // Assert: (c) それまでに何が届いていても、キャッシュ済み Flight4 が再送される
            expect(
              sentHandshakeTypes(transport.sent.slice(sent)),
              context,
            ).toContain(HandshakeType.server_hello_2);
            expect(externalModeState(server), context).toEqual(state);
          }
          if (committedKeys) {
            // Assert: (c) 再送でも serverRandom / ECDHE は commit 時のまま
            const { localRandom, localKeyPair } = externalModeState(server);
            expect({ localRandom, localKeyPair }, context).toEqual(
              committedKeys,
            );
          }
        } finally {
          vi.useRealTimers();
          await server.close().catch(() => {});
        }
      },
    );

    test.skipIf(seedSelected)(
      "covers commits, resends, drops and every verifier fault before the commit",
      () => {
        // Assert: commit・再送・commit 後の破棄・commit 前の各種拒否をすべて試した
        for (const key of [
          "commit/genuine",
          "commit/otherValidHandshake",
          "after commit/genuine/resent",
          "after commit/otherSource/dropped",
          "after commit/tamperedCookie/dropped",
          "after commit/otherParameters/dropped",
          "after commit/otherValidHandshake/dropped",
          "after commit/cookieless/dropped",
          "after commit/dtls13Cookieless/dropped",
          "after commit/dtls13WithCookie/dropped",
          "after commit/noCommonVersion/dropped",
          "after commit/malformed/dropped",
          "before commit/DTLS 1.3 selected",
          "before commit/noCommonVersion/none",
          "before commit/malformed/none",
          "mode/undefined",
          "mode/datagram-address",
          "mode/unpinned",
          "mode/authenticated-single-peer",
          "nested/genuine",
          "nested/dtls13Cookieless",
          "nested/dtls13WithCookie",
          "nested/noCommonVersion",
          "nested/malformed",
          "before commit/cookieless/none",
          "before commit/otherSource/false",
          "before commit/tamperedCookie/false",
          "before commit/otherParameters/false",
          "before commit/genuine/throw",
          "before commit/genuine/promise",
          "before commit/genuine/rejection",
          "before commit/genuine/one",
          "before commit/genuine/false",
        ]) {
          expect(covered.has(key), key).toBe(true);
        }
      },
    );
  },
);
