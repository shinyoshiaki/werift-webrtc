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
  clientHelloFragmentDatagram,
  createConnectedExternalModeServer,
  createCookieClientHello,
  createExternalModeServer,
  createListenerCookies,
  externalModeSrtpProfiles,
  externalModeState,
  peerA,
  peerB,
  peerKeyOf,
  unnegotiableParameters,
  wireVersions,
} from "../../e2e/externalHvrListener";
import { build12ClientHello } from "../../fixture";
import { sentHandshakeTypes } from "../../utils";
import {
  type ClientHelloEvent,
  drawFault,
  drawForgedFragment,
  drawFragments,
  drawRestartScenario,
  drawScenario,
  type RestartEvent,
  type VerifierFault,
} from "./generator";

/**
 * External cookie mode property of the DTLS 1.2 server
 * (`Options.verifyHelloVerifyCookie`), fed the genuine cookie-bearing
 * ClientHello and its copies (loss / retransmission) mixed in random order
 * with ClientHellos without a cookie, from another source, with a tampered
 * cookie, with other parameters, of another valid handshake from the same
 * source, offering DTLS 1.3, without a common version, not parsing, with a
 * valid cookie but no common parameter (cipher suite, curve, signature
 * algorithm, SRTP profile), or in fragments mixed with forged ones, through
 * `transport.onData` of a DTLS 1.2 only or dual-stack server, to the example
 * verifier or one that often answers with something other than `true` (false,
 * a throw, a Promise, a rejection, 1) and may hand another ClientHello to the
 * server synchronously (always dropped):
 * (a) the server never sends a HelloVerifyRequest; (b) it commits exactly
 * when a verifier call returned `true` for a ClientHello it can negotiate,
 * the ClientHello of that call, and pins its source; one it cannot negotiate
 * changes nothing in `"datagram-address"` (the verifier is asked again) and
 * ends the server in the other modes; (c) after the commit the verifier is never called again;
 * only a copy of the committed ClientHello sends anything (the cached Flight4,
 * same server random and key pair); (d) any other ClientHello changes nothing
 * and sends nothing, neither starts DTLS 1.3 nor ends the server; only before
 * the commit, one that selects DTLS 1.3 starts its engine. This holds in every
 * `peerIdentityMode`. At the end the committed ClientHello still gets the
 * cached Flight4, and a server still waiting commits the genuine ClientHello
 * retransmitted in fragments, whatever arrived before.
 *
 * The second property feeds the same kinds of ClientHellos to a connected
 * server (`acceptPeerRestart`): the connected association never changes, the
 * verifier's `true` alone starts a successor, copies of a pending successor's
 * ClientHello do not ask it, and at the end a new genuine restart ClientHello
 * in fragments gets a Flight4.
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

const unnegotiableKinds = Object.keys(
  unnegotiableParameters,
) as (keyof typeof unnegotiableParameters)[];

/** An unreliable verifier's answer instead of its honest one. */
const answerWithFault = (fault: VerifierFault): unknown => {
  switch (fault) {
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
        /** Set at the end: the verifier answers honestly from then on. */
        let reliable = false;
        const { server, transport, calls } = createExternalModeServer({
          cookies,
          options: {
            protocolVersions: scenario.dualStack
              ? [DtlsVersion.V1_3, DtlsVersion.V1_2]
              : [DtlsVersion.V1_2],
            peerIdentityMode: scenario.identityMode,
            srtpProfiles: externalModeSrtpProfiles,
          },
          verifier: (cookie, context) => {
            if (scenario.nested) deliver(scenario.nested, 1000);
            const honest = cookies.verify(cookie, context);
            const fault =
              scenario.verifier === "unreliable" && !reliable
                ? drawFault(random)
                : undefined;
            results.push(fault ?? honest);
            return fault === undefined ? honest : answerWithFault(fault);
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
            case "unnegotiable":
              return {
                hello: createCookieClientHello(
                  cookies,
                  peerA,
                  unnegotiableParameters[random.pick(unnegotiableKinds)],
                  cookieKey,
                ).ch2,
                peer: peerA,
              };
            case "malformed":
            case "genuineFragments":
            case "someFragments":
            case "forgedFragment":
              return { hello: genuine.ch2, peer: peerA };
          }
        };
        const genuineBody = genuine.ch2.serialize();
        const deliver = (event: ClientHelloEvent, recordSequence: number) => {
          const { hello, peer } = make(event);
          if (event === "genuineFragments" || event === "someFragments") {
            for (const [start, end] of drawFragments(
              random,
              genuineBody.length,
              event,
            )) {
              transport.onData(
                clientHelloFragmentDatagram(
                  genuineBody,
                  start,
                  end,
                  recordSequence,
                ),
                peer,
              );
            }
            return { hello, peer };
          }
          if (event === "forgedFragment") {
            const { start, end, body } = drawForgedFragment(
              random,
              genuineBody.length,
            );
            transport.onData(
              clientHelloFragmentDatagram(body, start, end, recordSequence),
              peer,
            );
            return { hello, peer };
          }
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
        let ended = false;
        const seenBeforeCommit = new Set<ClientHelloEvent>();
        const errors: Error[] = [];
        server.onError.subscribe((error) => errors.push(error));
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

            const fragmented =
              event === "genuineFragments" ||
              event === "someFragments" ||
              event === "forgedFragment";
            if (ended) {
              // Assert: 交渉の失敗で終了したサーバーは何にも反応しない
              expect(calls.length, at).toBe(before.calls);
              expect(sent, at).toEqual([]);
              expect(state, at).toEqual(before.state);
              continue;
            }
            if (committedHello && fragmented) {
              // Assert: (c) 断片が何を完成させても検証器は呼ばず、送るのは commit 済み CH2 への Flight4 だけ
              expect(calls.length, at).toBe(before.calls);
              expect(state, at).toEqual(before.state);
              if (!genuineBody.equals(committedHello)) {
                expect(sent, at).toEqual([]);
              } else if (sent.length > 0) {
                expect(sentHandshakeTypes(sent), at).toContain(
                  HandshakeType.server_hello_2,
                );
                covered.add(`after commit/${event}/resent`);
              }
              continue;
            }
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
            // 断片は、前に届いた断片と合わせて 1 回の配達で複数の ClientHello を完成させうる
            expect(asked, at).toBeLessThanOrEqual(fragmented ? 2 : 1);
            const accepted = asked > 0 && results.at(-1) === true;
            seenBeforeCommit.add(event);
            if (accepted && event === "unnegotiable") {
              // Assert: (b) 受理しても交渉できなければ commit しない。datagram-address は待ち受けを続け、他は終了する
              expect(state.clientHelloCommitted, at).toBe(false);
              expect(sentHandshakeTypes(sent), at).toEqual([]);
              if (server.peerIdentityMode === "datagram-address") {
                expect(sent, at).toEqual([]);
                expect(errors, at).toEqual([]);
                expect(state, at).toEqual(before.state);
                covered.add("unnegotiable/keeps waiting");
              } else {
                expect(errors, at).toHaveLength(1);
                expect(state.terminated, at).toBe(true);
                ended = true;
                covered.add("unnegotiable/ended");
              }
              continue;
            }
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
              // 断片から組み立てた ClientHello も、commit するのは正規の本文だけ
              expect(calls.at(-1)?.context.clientHello, at).toEqual(
                committedHello,
              );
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
              if (!fragmented) expect(asked, at).toBe(neverAsked ? 0 : 1);
              if (event === "someFragments" || event === "forgedFragment") {
                covered.add(`before commit/${event}`);
              }
              expect(sent, at).toEqual([]);
              expect(state, at).toEqual(before.state);
              covered.add(
                `before commit/${event}/${asked === 0 ? "none" : String(results.at(-1))}`,
              );
            }
          }
          if (!committedCopy && !ended) {
            // Act: 検証器を正常に戻し、正規の CH2 を断片で 2 回再送する（1 回目は偽の断片を追い出すことがある）
            reliable = true;
            const sent = transport.sent.length;
            for (const recordSequence of [2000, 2001]) {
              deliver("genuineFragments", recordSequence);
              await settle();
            }

            // Assert: それまでに何が届いていても、正規の CH2 を commit して Flight4 を送る
            const state = externalModeState(server);
            expect(state.clientHelloCommitted, context).toBe(true);
            expect(
              state.externallyVerifiedClientHello?.clientHello,
              context,
            ).toEqual(genuineBody);
            expect(
              sentHandshakeTypes(transport.sent.slice(sent)),
              context,
            ).toContain(HandshakeType.server_hello_2);
            for (const event of ["unnegotiable", "forgedFragment"] as const) {
              if (seenBeforeCommit.has(event)) {
                covered.add(`commit at the end/after ${event}`);
              }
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

    test.each(cases)(
      title(
        "a connected server keeps its association, starts a successor only for a ClientHello a verifier call returned true for, and still answers a genuine peer restart",
      ),
      async ({ seed }) => {
        // Arrange: 接続済みの外部モードのサーバーと、同じ送信元からの再起動の ClientHello を用意する
        const random = seededRandom(seed);
        const scenario = drawRestartScenario(random, steps);
        const cookies = createListenerCookies();
        const results: (boolean | VerifierFault)[] = [];
        let reliable = true;
        const {
          server,
          transport,
          calls,
          client,
          cookieKey,
          associationHello,
        } = await createConnectedExternalModeServer({
          cookies,
          options: {
            protocolVersions: scenario.dualStack
              ? [DtlsVersion.V1_3, DtlsVersion.V1_2]
              : [DtlsVersion.V1_2],
            peerIdentityMode: scenario.identityMode,
            srtpProfiles: externalModeSrtpProfiles,
          },
          verifier: (cookie, context) => {
            const honest = cookies.verify(cookie, context);
            const fault =
              scenario.verifier === "unreliable" && !reliable
                ? drawFault(random)
                : undefined;
            results.push(fault ?? honest);
            return fault === undefined ? honest : answerWithFault(fault);
          },
        });
        // 接続後は後継ハンドシェイクの再送タイマーを止め、届いた ClientHello への応答だけを見る
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        reliable = false;
        const singlePeer =
          scenario.identityMode === "authenticated-single-peer";
        const newRestart = (opts = {}) =>
          createCookieClientHello(cookies, peerA, opts, cookieKey);
        const genuine = newRestart();
        const same = { random: genuine.ch2.random, cookie: genuine.cookie };
        const sendFragments = (hello: ClientHello, sequence: number) => {
          const body = hello.serialize();
          for (const [start, end] of drawFragments(
            random,
            body.length,
            "genuineFragments",
          )) {
            transport.onData(
              clientHelloFragmentDatagram(body, start, end, sequence),
              peerA,
            );
          }
        };
        const make = (event: RestartEvent): ClientHello => {
          switch (event) {
            case "cookieless":
              return genuine.ch1;
            case "tamperedCookie": {
              const cookie = Buffer.from(genuine.cookie);
              cookie[random.int(0, cookie.length)] ^= random.int(1, 256);
              return build12ClientHello({ ...same, cookie });
            }
            case "otherParameters":
              return build12ClientHello({ ...same, ems: true });
            case "otherValidHandshake":
              return newRestart().ch2;
            case "dtls13WithCookie":
              return build12ClientHello({
                ...same,
                supportedVersions: wireVersions.dtls13And12,
              });
            case "noCommonVersion":
              return build12ClientHello({
                ...same,
                supportedVersions: wireVersions.unsupported,
              });
            case "unnegotiable":
              return newRestart(
                unnegotiableParameters[random.pick(unnegotiableKinds)],
              ).ch2;
            default:
              return genuine.ch2;
          }
        };
        const context = `${replay(seed)} ${JSON.stringify(scenario)}`;
        const keys = server.exportKeyingMaterial("EXTRACTOR-dtls_srtp", 60);
        const successor = (): { clientRandom: Buffer } | undefined =>
          (server as any).peerRestart;
        const expectAssociationKept = (at: string) => {
          expect(server.connected, at).toBe(true);
          expect(server.terminated, at).toBe(false);
          expect(
            server.exportKeyingMaterial("EXTRACTOR-dtls_srtp", 60),
            at,
          ).toEqual(keys);
        };
        try {
          await settle();
          for (const [step, event] of scenario.events.entries()) {
            const before = {
              sent: transport.sent.length,
              calls: calls.length,
              successor: successor(),
            };
            const at = `${context} step=${step} ${event}`;

            // Act: 接続済みのサーバーに ClientHello（または断片）を渡す
            const hello = make(event);
            if (event === "associationCopy") {
              transport.onData(associationHello, peerA);
            } else if (event === "genuineFragments") {
              sendFragments(hello, step + 1);
            } else if (event === "forgedFragment") {
              const { start, end, body } = drawForgedFragment(
                random,
                hello.serialize().length,
              );
              transport.onData(
                clientHelloFragmentDatagram(body, start, end, step + 1),
                peerA,
              );
            } else {
              transport.onData(
                clientHelloDatagram(hello, {
                  recordSequence: step + 1,
                  truncate: event === "malformed" ? 60 : 0,
                }),
                event === "otherSource" ? peerB : peerA,
              );
            }
            await settle();

            // Assert: 接続済みの association は変わらず、HelloVerifyRequest は送らない
            const asked = calls.length - before.calls;
            const sent = transport.sent.slice(before.sent);
            const types = sentHandshakeTypes(sent);
            expectAssociationKept(at);
            expect(
              types.includes(HandshakeType.hello_verify_request_3),
              at,
            ).toBe(false);
            const fragmented =
              event === "genuineFragments" || event === "forgedFragment";
            const neverAsked =
              event === "cookieless" ||
              // DTLS 1.2 専用のサーバーは DTLS 1.2 の ClientHello として扱う
              (event === "dtls13WithCookie" && scenario.dualStack) ||
              event === "noCommonVersion" ||
              event === "malformed" ||
              event === "associationCopy" ||
              (event === "otherSource" && !singlePeer);
            if (neverAsked) {
              // Assert: 検証器も後継ハンドシェイクも動かさず、何も送らない
              expect(asked, at).toBe(0);
              expect(sent, at).toEqual([]);
              expect(successor(), at).toBe(before.successor);
              covered.add(`restart/${event}/dropped`);
              continue;
            }
            const random32 = (h: ClientHello) => h.serialize().subarray(2, 34);
            if (
              !fragmented &&
              before.successor?.clientRandom.equals(random32(hello))
            ) {
              // Assert: 進行中の後継と同じ random の ClientHello は検証器に渡さない
              expect(asked, at).toBe(0);
              expect(successor(), at).toBe(before.successor);
              const copy = event === "genuine" || event === "otherSource";
              expect(types.includes(HandshakeType.server_hello_2), at).toBe(
                copy,
              );
              covered.add(
                `restart/${event}/pending ${copy ? "copy" : "other"}`,
              );
              continue;
            }
            const accepted = asked > 0 && results.at(-1) === true;
            if (!fragmented) expect(asked, at).toBe(1);
            if (!accepted) {
              // Assert: true 以外では後継を始めない（断片は進行中の後継の CH2 を完成させ Flight4 を再送させうる）
              expect(successor(), at).toBe(before.successor);
              if (!fragmented) expect(sent, at).toEqual([]);
              covered.add(`restart/${event}/not accepted`);
              continue;
            }
            const started =
              asked > 0 ? calls.at(-1)?.context.clientHello : undefined;
            if (event === "unnegotiable") {
              // Assert: 交渉できない後継は Flight4 を送らない。datagram-address では待ち、他では破棄される
              expect(types, at).toEqual([]);
              expect(successor() !== undefined, at).toBe(
                scenario.identityMode === "datagram-address",
              );
              covered.add(`restart/unnegotiable/${scenario.identityMode}`);
              continue;
            }
            // Assert: true を返した ClientHello の後継だけが始まり、Flight4 を送る
            expect(
              successor()?.clientRandom.equals(started!.subarray(2, 34)),
              at,
            ).toBe(true);
            expect(types, at).toContain(HandshakeType.server_hello_2);
            covered.add(`restart/${event}/started`);
          }

          // Act: 検証器を正常に戻し、新しい正規の再起動 ClientHello を断片で 2 回送る
          reliable = true;
          const last = newRestart().ch2;
          const before = { sent: transport.sent.length, calls: calls.length };
          for (const sequence of [2000, 2001]) {
            sendFragments(last, sequence);
            await settle();
          }

          // Assert: それまでに何が届いていても、その ClientHello を 1 回だけ受理して Flight4 を送る
          expect(
            sentHandshakeTypes(transport.sent.slice(before.sent)),
            context,
          ).toContain(HandshakeType.server_hello_2);
          expect(
            calls
              .slice(before.calls)
              .filter(({ context: c }) =>
                c.clientHello.equals(last.serialize()),
              ),
            context,
          ).toHaveLength(1);
          expectAssociationKept(context);
        } finally {
          vi.useRealTimers();
          await client.close().catch(() => {});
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
          "after commit/unnegotiable/dropped",
          "after commit/genuineFragments/resent",
          "commit/genuineFragments",
          "before commit/someFragments",
          "before commit/forgedFragment",
          "commit at the end/after unnegotiable",
          "commit at the end/after forgedFragment",
          "unnegotiable/keeps waiting",
          "unnegotiable/ended",
          "nested/unnegotiable",
          "nested/genuineFragments",
          "restart/genuine/started",
          "restart/genuine/pending copy",
          "restart/genuine/not accepted",
          "restart/genuineFragments/started",
          "restart/otherValidHandshake/started",
          "restart/tamperedCookie/pending other",
          "restart/tamperedCookie/not accepted",
          "restart/otherParameters/not accepted",
          "restart/forgedFragment/not accepted",
          "restart/unnegotiable/datagram-address",
          "restart/unnegotiable/unpinned",
          "restart/unnegotiable/authenticated-single-peer",
          "restart/cookieless/dropped",
          "restart/otherSource/dropped",
          "restart/dtls13WithCookie/dropped",
          "restart/dtls13WithCookie/not accepted",
          "restart/noCommonVersion/dropped",
          "restart/malformed/dropped",
          "restart/associationCopy/dropped",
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
