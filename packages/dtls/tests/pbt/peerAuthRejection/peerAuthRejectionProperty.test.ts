import { describe, expect, test } from "vitest";

import {
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import { OfferedPsks } from "../../../src/handshake/extensions/preSharedKey";
import { SignatureScheme13 } from "../../../src/handshake/extensions/signatureAlgorithms";
import { ClientHello } from "../../../src/handshake/message/client/hello";
import { ServerHello } from "../../../src/handshake/message/server/hello";
import { ContentType } from "../../../src/record/const";
import { CLIENT_HELLO, groupModes, SERVER_HELLO } from "../../hybrid13";
import {
  classicOptions,
  closePair,
  createPqAuthPair,
  type InternalOverrides,
  mlDsaOptions,
  type PqAuthPair,
  PSK,
  pskOptions,
  runHandshake,
} from "../../pqAuth13";
import {
  certificateOptions,
  createHandshakeTamper,
  dtls13Engine,
  observeDtlsPair,
  settlePairedTransport,
  waitUntil,
} from "../../utils";

/**
 * DTLS 1.3 never falls back from the experimental peer authentication: for
 * every {@link KINDS} entry (peers without the method, peers that ignore the
 * negotiation, other PSKs, hellos changed on the path) the handshake fails
 * for the reason of that kind, neither side connects and neither side reports
 * a peer authentication. Two cases are decided by the design, not by the kind:
 * - what the first ClientHello already shows (`firstHello`) is not reported
 *   before an address cookie is verified: the server answers with an alert at
 *   most and does not fail, because anyone could have sent that ClientHello;
 * - a client whose certificate the server rejects has finished its own side
 *   before (`clientFinishes`, as in any TLS 1.3 handshake).
 *
 * The seed picks the kind, so any `KINDS` length of consecutive seeds covers
 * all of them; the address validation, the certificate signature (self-signed
 * or RFC 9925 unsigned) and the changed bits are random. CI runs
 * `WERIFT_DTLS_PEER_AUTH_REJECTION_SEEDS` (default: one per kind) seeds from
 * `WERIFT_DTLS_PEER_AUTH_REJECTION_SEED` (default 1).
 */
type Kind = {
  client: () => InternalOverrides;
  server: () => InternalOverrides;
  reason: RegExp;
  /** Changes the peers or the path; returns how often it took effect. */
  arrange?: (pair: PqAuthPair) => () => number;
  /** The side that must report the reason (default: either). */
  failing?: "client" | "server";
  /** The server sees the reason in the first ClientHello. */
  firstHello?: boolean;
  /** The client has authenticated the server before the server fails. */
  clientFinishes?: boolean;
};

const PRE_SHARED_KEY = 41;
const PSK_KEY_EXCHANGE_MODES = 45;
const { mldsa44, ecdsa_secp256r1_sha256 } = SignatureScheme13;
const NO_COMMON_SCHEME = /no overlapping|handshake_failure|HandshakeFailure/i;
/** 1 datagram に収まり、経路上で書き換えられる ClientHello。 */
const small = { namedGroups: [...groupModes.classic] };

const flipBit = (random: SeededRandom, value: Buffer, from = 0) => {
  const copy = Buffer.from(value);
  copy[random.int(from, copy.length)] ^= 1 << random.int(0, 8);
  return copy;
};

/** Make `object[property]` read as `value` whatever the handshake writes. */
const pin = (object: object, property: string, value: unknown) =>
  Object.defineProperty(object, property, {
    get: () => value,
    set: () => {},
    configurable: true,
  });

const kindsOf = (
  random: SeededRandom,
  addressValidation: "none" | "dtls-cookie",
): Record<string, Kind> => {
  const unsigned = random.chance(0.5);
  const mlDsa = (extra: InternalOverrides = {}) =>
    mlDsaOptions(extra, { unsigned });
  const classic = (type: "ec" | "rsa", extra: InternalOverrides = {}) =>
    classicOptions({ ...certificateOptions(type), ...extra });
  const mlDsaServer = () =>
    mlDsa({ certificateRequest: true, addressValidation });
  const pskServer = () => pskOptions({ addressValidation });

  const clientHello = (
    change: (hello: ClientHello) => void,
    reason: RegExp,
    firstHello = true,
  ): Kind => ({
    client: () => pskOptions(small),
    server: () => pskOptions({ ...small, addressValidation }),
    reason,
    firstHello,
    failing: "server",
    arrange: (pair) => {
      let changed = 0;
      pair.clientTransport.impair = createHandshakeTamper({
        msgType: CLIENT_HELLO,
        mutate: (body) => {
          const hello = ClientHello.deSerialize(body);
          change(hello);
          changed++;
          return hello.serialize();
        },
      });
      return () => changed;
    },
  });
  const serverHello = (
    change: (hello: ServerHello) => void,
    reason: RegExp,
  ): Kind => ({
    client: () => pskOptions(small),
    server: () => pskOptions(small),
    reason,
    failing: "client",
    arrange: (pair) => {
      let changed = 0;
      pair.serverTransport.impair = createHandshakeTamper({
        msgType: SERVER_HELLO,
        mutate: (body) => {
          const hello = ServerHello.deSerialize(body);
          change(hello);
          changed++;
          return hello.serialize();
        },
      });
      return () => changed;
    },
  });
  /** 両方の ClientHello で同じ場所を変えるため、先に選ぶ。 */
  const randomMask = flipBit(random, Buffer.alloc(28));
  const selectedIdentity = random.int(1, 0x10000);

  return {
    "ML-DSA client × ECDSA server": {
      client: () => mlDsa(),
      server: () => classic("ec", { addressValidation }),
      reason: NO_COMMON_SCHEME,
    },
    "ML-DSA client × RSA server": {
      client: () => mlDsa(),
      server: () => classic("rsa", { addressValidation }),
      reason: NO_COMMON_SCHEME,
    },
    "ECDSA client × ML-DSA server": {
      client: () => classic("ec"),
      server: mlDsaServer,
      reason: NO_COMMON_SCHEME,
    },
    "RSA client × ML-DSA server": {
      client: () => classic("rsa"),
      server: mlDsaServer,
      reason: NO_COMMON_SCHEME,
    },
    "a server that ignores signature_algorithms": {
      client: () => mlDsa(),
      server: () => classic("ec"),
      reason: /CertificateVerify|signature/i,
      failing: "client",
      arrange: (pair) => {
        let sent = 0;
        pair.clientTransport.impair = (data) => {
          // server の engine に、client が ECDSA を提示したものとして扱わせる
          pin(dtls13Engine(pair.server), "peerSignatureSchemes", [
            ecdsa_secp256r1_sha256,
          ]);
          sent++;
          return [data];
        };
        return () => sent;
      },
    },
    "a client that ignores CertificateRequest": {
      // mldsa44 も提示するが、ECDSA で署名する
      client: () =>
        classic("ec", { signatureSchemes: [mldsa44, ecdsa_secp256r1_sha256] }),
      server: mlDsaServer,
      reason: /CertificateVerify algorithm 0x403 not negotiated/,
      failing: "server",
      clientFinishes: true,
      arrange: (pair) => {
        const engine = dtls13Engine(pair.client);
        pin(engine, "certificateRequestSignatureSchemes", [
          ecdsa_secp256r1_sha256,
        ]);
        pin(engine, "presentClientCertificate", true);
        return () => 1;
      },
    },
    "another PSK under the same identity": {
      client: () =>
        pskOptions({
          externalPsk: { ...PSK, key: flipBit(random, PSK.key) },
        }),
      server: pskServer,
      reason: /binder verification failed/,
      failing: "server",
    },
    "an unknown PSK identity": {
      client: () =>
        pskOptions({
          externalPsk: { ...PSK, identity: flipBit(random, PSK.identity) },
        }),
      server: pskServer,
      reason: /unknown PSK identity/,
      firstHello: true,
      failing: "server",
    },
    "ClientHello: the binder": clientHello(
      (hello) => {
        const last = hello.extensions.at(-1)!;
        // 末尾の 32 byte が binder
        last.data = flipBit(random, last.data, last.data.length - 32);
      },
      /binder verification failed/,
      false,
    ),
    "ClientHello: the random (covered by the binder)": clientHello(
      (hello) => {
        hello.random.random_bytes = Buffer.from(
          hello.random.random_bytes.map((byte, i) => byte ^ randomMask[i]),
        );
      },
      /binder verification failed/,
      false,
    ),
    "ClientHello: pre_shared_key not last": clientHello((hello) => {
      const offer = hello.extensions.pop()!;
      hello.extensions.splice(random.int(0, hello.extensions.length), 0, offer);
    }, /not the last extension/),
    "ClientHello: psk_ke only": clientHello((hello) => {
      hello.extensions.find((e) => e.type === PSK_KEY_EXCHANGE_MODES)!.data =
        Buffer.from([1, 0]);
    }, /does not support psk_dhe_ke/),
    "ClientHello: no psk_key_exchange_modes": clientHello((hello) => {
      hello.extensions = hello.extensions.filter(
        (e) => e.type !== PSK_KEY_EXCHANGE_MODES,
      );
    }, /without psk_key_exchange_modes/),
    "ClientHello: no pre_shared_key": clientHello((hello) => {
      hello.extensions.pop();
    }, /offers no pre_shared_key/),
    // identity は見つかり（unknown ではない）、binder の対象範囲が変わるので拒否される
    "ClientHello: an unknown identity first": clientHello(
      (hello) => {
        const last = hello.extensions.at(-1)!;
        const psks = OfferedPsks.fromData(last.data);
        psks.identities.unshift({
          identity: Buffer.from("unknown"),
          obfuscatedTicketAge: 0,
        });
        psks.binders.unshift(Buffer.alloc(32));
        last.data = psks.serializeData();
      },
      /binder verification failed/,
      false,
    ),
    "ServerHello: an identity that was not offered": serverHello(
      (hello) => {
        const data = Buffer.alloc(2);
        data.writeUInt16BE(selectedIdentity);
        hello.extensions.find((e) => e.type === PRE_SHARED_KEY)!.data = data;
      },
      new RegExp(`selected_identity ${selectedIdentity} was not offered`),
    ),
    "ServerHello: no pre_shared_key": serverHello((hello) => {
      hello.extensions = hello.extensions.filter(
        (e) => e.type !== PRE_SHARED_KEY,
      );
    }, /did not select the external PSK/),
    "PSK client × certificate server": {
      client: () => pskOptions(),
      server: () =>
        random.chance(0.5)
          ? classic(random.pick(["ec", "rsa"] as const), { addressValidation })
          : mlDsaServer(),
      reason: /missing_extension|MissingExtension/,
      firstHello: true,
    },
    "certificate client × PSK server": {
      client: () => classic(random.pick(["ec", "rsa"] as const)),
      server: pskServer,
      reason: /offers no pre_shared_key/,
      firstHello: true,
      failing: "server",
    },
    "ML-DSA client × PSK server": {
      client: () => mlDsa(),
      server: pskServer,
      reason: /offers no pre_shared_key/,
      firstHello: true,
      failing: "server",
    },
  };
};
const KINDS = Object.keys(kindsOf(seededRandom(1), "none"));

describe("DTLS 1.3 experimental peer authentication rejections (property)", () => {
  const { cases, title, seedSelected } = propertySeeds(
    "WERIFT_DTLS_PEER_AUTH_REJECTION",
    { seeds: KINDS.length },
  );
  const covered = new Set<string>();

  test.each(cases)(
    title("never connects, for the reason of the kind"),
    async ({ seed }) => {
      // Arrange: seed で拒否の種類、乱数で変える場所と address validation を選ぶ
      const random = seededRandom(seed);
      const name =
        KINDS[(((seed - 1) % KINDS.length) + KINDS.length) % KINDS.length];
      const addressValidation = random.pick(["none", "dtls-cookie"] as const);
      const kind = kindsOf(random, addressValidation)[name];
      const label = `${name} (address validation ${addressValidation})`;
      const pair = createPqAuthPair({
        client: kind.client(),
        server: kind.server(),
      });
      const applied = kind.arrange?.(pair) ?? (() => 1);
      try {
        if (kind.firstHello && addressValidation === "dtls-cookie") {
          // Act: client が ClientHello を再送するまで進める
          const seen = observeDtlsPair(pair);
          void pair.client.connect().catch(() => {});
          await waitUntil(() => pair.clientTransport.sent.length > 0);
          await settlePairedTransport();
          const firstFlight = pair.clientTransport.sent.length;
          await waitUntil(() => pair.clientTransport.sent.length > firstFlight);
          await settlePairedTransport();

          // Assert: server は alert 以外を返さず、失敗もせず、どちらも接続しない
          expect(
            pair.serverTransport.sent.filter(
              ([contentType]) => contentType !== ContentType.alert,
            ),
            label,
          ).toEqual([]);
          expect(seen.serverErrors, label).toEqual([]);
          expect(seen.clientConnected || seen.serverConnected, label).toBe(
            false,
          );
          expect(pair.server.peerAuthentication, label).toBeUndefined();
          covered.add(name);
          return;
        }
        // Act: ハンドシェイクを試み、理由を報告する側と遅れて届くメッセージを待つ
        const seen = await runHandshake(pair);
        if (kind.failing) {
          await waitUntil(() => seen[`${kind.failing!}Errors`].length > 0);
        }
        await settlePairedTransport();

        // Assert: 種類どおりの理由で失敗し、ほかの認証に切り替わって接続しない
        const errors = kind.failing
          ? seen[`${kind.failing}Errors`]
          : [...seen.clientErrors, ...seen.serverErrors];
        expect(errors.map(String).join(), label).toMatch(kind.reason);
        expect(applied(), label).toBeGreaterThan(0);
        expect(seen.serverConnected, label).toBe(false);
        expect(pair.server.peerAuthentication, label).toBeUndefined();
        if (!kind.clientFinishes) {
          expect(seen.clientConnected, label).toBe(false);
          expect(pair.client.peerAuthentication, label).toBeUndefined();
        }
        covered.add(name);
      } finally {
        await closePair(pair);
      }
    },
  );

  test.skipIf(seedSelected)("the seeds covered every kind", () => {
    // Assert: どの種類も 1 回以上通っている
    expect([...covered].sort()).toEqual([...KINDS].sort());
  });
});
