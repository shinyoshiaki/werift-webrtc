import { describe, expect, it, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import type { Connection } from "../../../../ice/src";
import { CandidatePair, CandidatePairState } from "../../../../ice/src";
import { Candidate } from "../../../../ice/src/candidate";
import {
  connectionDatagramEvent,
  type IceDatagramContext,
} from "../../../../ice/src/internal/datagram";
import { Event } from "../../../src/imports/common";
import type { DtlsSocket } from "../../../src/imports/dtls";
import type { RTCDtlsFingerprint } from "../../../src/transport/dtls-certificate";
import {
  hasSupportedFingerprint,
  sameFingerprintSet,
} from "../../../src/transport/dtls-fingerprint";
import { createIceTransport } from "../../../src/transport/dtls-ice-transport";
import { TransportReadiness } from "../../../src/transport/dtls-readiness";
import { SrtpAccess } from "../../../src/transport/dtls-srtp";
import { IceSpedTransport } from "../../../src/transport/sped";

/**
 * Properties of the pieces a DTLS association handover (issue 927, RFC 8842
 * section 3.1) replaces or resets, each over random operation sequences:
 * - C: the DTLS carriers (`createIceTransport`, `IceSpedTransport`) send a
 *   retired association's records only over the pair pinned before the
 *   selection changed, receive nothing once retired, and a new association's
 *   carrier takes DTLS from the previous selected pair only after it received
 *   DTLS on a current pair;
 * - F: `sameFingerprintSet` / `hasSupportedFingerprint` follow the certificate
 *   set and the supported algorithms, whatever the notation;
 * - R: `TransportReadiness.resetForNewAssociation` and `SrtpAccess.reset` drop
 *   every milestone, timestamp, key and permission, and keep the waiters.
 *
 * CI runs `WERIFT_HANDOVER_CARRIER_SEEDS` (default 100) seeds from
 * `WERIFT_HANDOVER_CARRIER_SEED` (default 1), `WERIFT_HANDOVER_CARRIER_STEPS`
 * (default 30) operations each. A failing title prints the replay environment.
 * The fixed scenes below are the former example tests, with their literal
 * expectations.
 */

function createRecordingNominatedPair(host: string, port: number) {
  const sentOnPair: { data: Buffer; addr: [string, number] }[] = [];
  const protocol = {
    type: "udp",
    localCandidate: new Candidate("f", 1, "udp", 1, "1.2.3.4", 1, "host"),
    sendData: async (data: Buffer, addr: [string, number]) => {
      sentOnPair.push({ data: Buffer.from(data), addr });
    },
  } as any;
  const pair = new CandidatePair(
    protocol,
    new Candidate("r", 1, "udp", 1, host, port, "host"),
    true,
  );
  pair.requestsReceived = 1;
  pair.updateState(CandidatePairState.SUCCEEDED);
  pair.nominated = true;
  return { pair, protocol, sentOnPair };
}

function createIceStub(generation = 1) {
  const sentOnIce: Buffer[] = [];
  const ice = {
    generation,
    nominated: undefined as CandidatePair | undefined,
    checkList: [] as CandidatePair[],
    state: "connected",
    applicationDataReady: true,
    stateChanged: new Event<[string]>(),
    canSendApplicationData: () => ice.nominated !== undefined,
    send: async (data: Buffer) => {
      sentOnIce.push(Buffer.from(data));
    },
  };
  return Object.assign(ice, { sentOnIce }) as typeof ice &
    Connection & {
      sentOnIce: Buffer[];
    };
}

const dtls = Buffer.from([22, 1, 2, 3]);

const datagramFrom = (
  { pair, protocol }: ReturnType<typeof createRecordingNominatedPair>,
  fields: Partial<IceDatagramContext> & { generation: number },
): IceDatagramContext => ({
  bytes: dtls,
  source: pair.remoteAddr,
  protocol,
  pair,
  authenticated: true,
  ...fields,
});

function createReadiness() {
  return new TransportReadiness({
    onAttemptChanged: new Event<[]>(),
    onStateChange: new Event(),
    isTerminated: () => false,
    lastError: () => undefined,
  });
}

const fakeDtlsSocket = (seed: number) =>
  ({
    srtp: { srtpProfile: 0x0001 },
    extractSessionKeys: (keyLength: number, saltLength: number) => ({
      localKey: Buffer.alloc(keyLength, seed),
      localSalt: Buffer.alloc(saltLength, seed + 1),
      remoteKey: Buffer.alloc(keyLength, seed + 2),
      remoteSalt: Buffer.alloc(saltLength, seed + 3),
    }),
  }) as unknown as DtlsSocket;

const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

describe("issue 927 handover pieces: fixed scenes", () => {
  it("a retired IceTransport sends over the pair pinned before the selection was cleared, and receives nothing", async () => {
    // Arrange: nominated pair を pin してから ICE restart で選択が消える
    const ice = createIceStub();
    const nominated = createRecordingNominatedPair("9.9.9.9", 9);
    ice.nominated = nominated.pair;
    const carrier = createIceTransport(ice);
    const received: Buffer[] = [];
    carrier.onData = (buf) => received.push(buf);
    (carrier as any).pin();
    ice.nominated = undefined;

    // Act: 置き換えられる association の carrier を retire し、送信と受信を試す
    (carrier as any).retire();
    await carrier.send(Buffer.from("close_notify"));
    connectionDatagramEvent(ice).execute(
      datagramFrom(nominated, { generation: 1 }),
    );

    // Assert: 送信は pin した pair へ直接届き ICE には流れず、受信は無い
    expect(nominated.sentOnPair.map((s) => s.data.toString())).toEqual([
      "close_notify",
    ]);
    expect(nominated.sentOnPair[0]!.addr).toEqual(["9.9.9.9", 9]);
    expect(ice.sentOnIce.length).toBe(0);
    expect(received).toHaveLength(0);
  });

  it("pin() alone leaves an IceTransport sending over ICE", async () => {
    // Arrange: 選択済みの pair がある carrier
    const ice = createIceStub();
    const { pair, sentOnPair } = createRecordingNominatedPair("9.9.9.9", 9);
    ice.nominated = pair;
    const carrier = createIceTransport(ice);

    // Act: pin() だけ呼んで送信する (description が commit されない場合)
    (carrier as any).pin();
    await carrier.send(Buffer.from("x"));

    // Assert: 送信は従来どおり ICE 経由で、pin した pair へは直接送られない
    expect(ice.sentOnIce.length).toBe(1);
    expect(sentOnPair).toHaveLength(0);
  });

  it("a retired IceSpedTransport sends over the pinned pair and receives nothing", async () => {
    // Arrange: pin 後に選択が消えた SPED carrier
    const ice = createIceStub();
    const nominated = createRecordingNominatedPair("9.9.9.9", 9);
    ice.nominated = nominated.pair;
    const carrier = new IceSpedTransport(ice);
    const received: Buffer[] = [];
    carrier.onData = (buf) => received.push(buf);
    carrier.pin();
    ice.nominated = undefined;

    // Act: retire して send / sendAndWait / sendMediaAndWait と受信を試す
    carrier.retire();
    await carrier.send(Buffer.from("abort"));
    await carrier.sendAndWait(Buffer.from("close_notify"));
    await carrier.sendMediaAndWait(Buffer.from("srtp"));
    connectionDatagramEvent(ice).execute(
      datagramFrom(nominated, { generation: 1 }),
    );

    // Assert: DTLS record は pin した pair へ届き、メディアは捨てられ、受信は無い
    expect(nominated.sentOnPair.map((s) => s.data.toString())).toEqual([
      "abort",
      "close_notify",
    ]);
    expect(ice.sentOnIce.length).toBe(0);
    expect(received).toHaveLength(0);
  });

  it("pin() alone leaves an IceSpedTransport sending over ICE", async () => {
    // Arrange: 選択済みの pair がある SPED carrier
    const ice = createIceStub();
    const { pair, sentOnPair } = createRecordingNominatedPair("9.9.9.9", 9);
    ice.nominated = pair;
    const carrier = new IceSpedTransport(ice);

    // Act: pin() だけ呼んで送信する
    carrier.pin();
    await carrier.send(Buffer.from("x"));

    // Assert: 送信は従来どおり ICE 経由
    expect(ice.sentOnIce.length).toBe(1);
    expect(sentOnPair).toHaveLength(0);
  });

  it("the first association's carrier accepts DTLS from the previous selected pair", () => {
    // Arrange: 既定 (最初の association) の carrier
    const ice = createIceStub(2);
    const carrier = createIceTransport(ice);
    const received: Buffer[] = [];
    carrier.onData = (buf) => received.push(buf);

    // Act: ICE restart 後に旧 pair から DTLS が届く
    connectionDatagramEvent(ice).execute(
      datagramFrom(createRecordingNominatedPair("8.8.8.8", 8), {
        generation: 1,
        fromPreviousSelectedPair: true,
      }),
    );

    // Assert: 受け取る
    expect(received).toHaveLength(1);
  });

  it("a new association's carrier drops previous selected pair DTLS until it delivers DTLS on a current pair", () => {
    // Arrange: handover で作られた carrier (acceptPreviousSelectedPair: false)
    const ice = createIceStub(2);
    const carrier = createIceTransport(ice, {
      acceptPreviousSelectedPair: false,
    });
    const received: Buffer[] = [];
    carrier.onData = (buf) => received.push(buf);
    const previous = createRecordingNominatedPair("8.8.8.8", 8);
    const current = createRecordingNominatedPair("9.9.9.9", 9);
    const datagram = connectionDatagramEvent(ice);
    const fromPrevious = { generation: 1, fromPreviousSelectedPair: true };

    // Act: 旧 pair の DTLS、現世代の認証済み pair の DTLS、再び旧 pair の DTLS
    datagram.execute(datagramFrom(previous, fromPrevious));
    const afterFirst = received.length;
    datagram.execute(datagramFrom(current, { generation: 2 }));
    const afterCurrent = received.length;
    datagram.execute(datagramFrom(previous, fromPrevious));

    // Assert: 最初の旧 pair は捨て、現世代で一度届けた後の旧 pair は受け取る
    expect(afterFirst).toBe(0);
    expect(afterCurrent).toBe(1);
    expect(received).toHaveLength(2);
  });

  it("sameFingerprintSet ignores case, colons, order and duplicates", () => {
    // Arrange: 同じ証明書集合の別表記
    const a = [
      { algorithm: "sha-256", value: "AB:CD:EF:01" },
      { algorithm: "sha-1", value: "12:34:56:78" },
    ];
    const b = [
      { algorithm: "SHA-1", value: "12345678" },
      { algorithm: "SHA-256", value: "abcdef01" },
      { algorithm: "SHA-256", value: "abcdef01" },
    ];

    // Act: 比較する
    const same = sameFingerprintSet(a, b);
    const differentValue = sameFingerprintSet(a, [
      { algorithm: "sha-256", value: "AB:CD:EF:02" },
      { algorithm: "sha-1", value: "12:34:56:78" },
    ]);
    const subset = sameFingerprintSet(a, [a[0]!]);

    // Assert: 表記・順序・重複によらず同じ集合だけ true
    expect(same).toBe(true);
    expect(differentValue).toBe(false);
    expect(subset).toBe(false);
  });

  it("hasSupportedFingerprint needs a supported algorithm with a value", () => {
    // Arrange / Act: 対応する/しない algorithm と空の値の組み合わせ
    const supported = hasSupportedFingerprint([
      { algorithm: "md5", value: "12:34:56:78" },
      { algorithm: "SHA-256", value: "AB:CD:EF:01" },
    ]);
    const unsupportedOnly = hasSupportedFingerprint([
      { algorithm: "md5", value: "12:34:56:78" },
    ]);
    const emptyValue = hasSupportedFingerprint([
      { algorithm: "sha-256", value: "" },
    ]);
    const none = hasSupportedFingerprint([]);

    // Assert: 対応 algorithm かつ値ありのときだけ true
    expect(supported).toBe(true);
    expect(unsupportedOnly).toBe(false);
    expect(emptyValue).toBe(false);
    expect(none).toBe(false);
  });

  test("a new DTLS association resets every readiness milestone and keeps the waiters registered", async () => {
    // Arrange: 3 つの milestone に達した TransportReadiness
    const readiness = createReadiness();
    readiness.startHandshake(1);
    readiness.reachWriteReady();
    readiness.authenticatePeer(2);
    readiness.reachHandshakeComplete();

    // Act: 新しい association で全て巻き戻し、writeReady を待ち始める
    readiness.resetForNewAssociation();
    let released = false;
    const waiter = readiness.waitFor("writeReady").then(() => {
      released = true;
    });
    const snapshotAfterReset = readiness.snapshot();
    await flushMicrotasks();
    const releasedBeforeNewMilestone = released;
    readiness.reachWriteReady();
    await waiter;

    // Assert: 3 つとも未到達 + 計測時刻も消え、waiter は新しい milestone で解放される
    expect(snapshotAfterReset).toEqual({
      writeReady: false,
      peerAuthenticated: false,
      handshakeComplete: false,
    });
    expect(readiness.handshakeStartedAt).toBeUndefined();
    expect(readiness.peerAuthenticatedAt).toBeUndefined();
    expect(releasedBeforeNewMilestone).toBe(false);
    expect(released).toBe(true);
  });

  test("a new DTLS association drops the SRTP keys and both permissions", () => {
    // Arrange: 鍵を導出済みで、読み書きが許可された SrtpAccess
    const access = new SrtpAccess();
    const socket = fakeDtlsSocket(1);
    const oldSessions = access.installKeys(socket);
    access.update({ peerAuthenticated: true, earlyServerWriteAllowed: false });
    expect(access.canRead && access.canWrite).toBe(true);

    // Act: 新しい association で reset する
    access.reset();

    // Assert: 鍵も権限も無く、次の installKeys は新しい session を導出する
    expect(access.keysInstalled).toBe(false);
    expect(access.canRead).toBe(false);
    expect(access.canWrite).toBe(false);
    expect(access.installKeys(socket).srtp).not.toBe(oldSessions.srtp);
  });
});

type CarrierKind = "ice" | "sped";
type Destination = "ice" | number | "dropped";

describe("issue 927 handover pieces (property)", propertyOptions(), () => {
  const { cases, seedSelected, steps, title } = propertySeeds(
    "WERIFT_HANDOVER_CARRIER",
    { seeds: 100, steps: 30 },
  );
  const coverage = new Map<string, number>();
  const count = (key: string) =>
    coverage.set(key, (coverage.get(key) ?? 0) + 1);

  test.each(cases)(
    title(
      "C: a retired carrier sends only over the pair pinned before, receives nothing, and a new association's carrier takes the previous pair's DTLS only after a current pair's",
    ),
    async ({ seed }) => {
      // Arrange: 3 つの pair を持つ ICE と、ランダムな種類の carrier
      const random = seededRandom(seed);
      const ice = createIceStub(1);
      const pairs = [
        createRecordingNominatedPair("9.9.9.9", 9),
        createRecordingNominatedPair("8.8.8.8", 8),
        createRecordingNominatedPair("7.7.7.7", 7),
      ];
      const kind = random.pick<CarrierKind>(["ice", "sped"]);
      const acceptsPreviousAtStart = random.chance(0.5);
      const carrier =
        kind === "ice"
          ? createIceTransport(ice, {
              acceptPreviousSelectedPair: acceptsPreviousAtStart,
            })
          : new IceSpedTransport(ice);
      const ops = carrier as unknown as {
        pin(): void;
        retire(): void;
        close(): Promise<void>;
        send(data: Buffer): Promise<void>;
      };
      const received: string[] = [];
      carrier.onData = (buf) => received.push(buf.subarray(1).toString());
      const model = {
        selected: undefined as number | undefined,
        pinned: undefined as number | undefined,
        retired: false,
        closed: false,
        acceptsPrevious: acceptsPreviousAtStart,
      };
      const expectedIce: string[] = [];
      const expectedOnPair: string[][] = [[], [], []];
      const expectedReceived: string[] = [];
      const history: string[] = [`${kind} accepts=${acceptsPreviousAtStart}`];
      const send = (label: string, to: Destination) => {
        if (to === "ice") expectedIce.push(label);
        else if (to !== "dropped") expectedOnPair[to].push(label);
        count(`${kind}:send:${typeof to === "number" ? "pinned" : to}`);
      };

      for (let step = 0; step < steps; step++) {
        const op = pickCarrierOp(random, kind, model);
        history.push(op.name);
        const label = `${step}`;

        // Act: 1 操作を適用し、モデルも同じ規則で進める
        switch (op.name) {
          case "select": {
            const index = random.int(0, pairs.length);
            ice.nominated = pairs[index].pair;
            model.selected = index;
            history.push(`=${index}`);
            break;
          }
          case "clear":
            ice.nominated = undefined;
            model.selected = undefined;
            break;
          case "restart":
            ice.generation++;
            break;
          case "pin":
            ops.pin();
            if (!model.retired) model.pinned = model.selected ?? model.pinned;
            break;
          case "retire":
            ops.retire();
            if (!model.closed && !model.retired) {
              model.pinned ??= model.selected;
              model.retired = true;
            }
            break;
          case "close":
            await ops.close();
            model.closed = true;
            break;
          case "send":
            await ops.send(Buffer.from(label));
            send(
              label,
              model.closed
                ? "dropped"
                : model.retired
                  ? (model.pinned ?? "dropped")
                  : "ice",
            );
            break;
          case "sendMedia":
            await (carrier as IceSpedTransport).sendMediaAndWait(
              Buffer.from(label),
            );
            send(label, "dropped");
            break;
          case "current": {
            const index = random.int(0, pairs.length);
            const authenticated = random.chance(0.8);
            const stale = random.chance(0.2);
            connectionDatagramEvent(ice).execute(
              datagramFrom(pairs[index], {
                bytes: Buffer.concat([Buffer.from([22]), Buffer.from(label)]),
                generation: stale ? ice.generation - 1 : ice.generation,
                authenticated,
              }),
            );
            const listening = !model.retired && !model.closed;
            if (listening && kind === "ice" && authenticated && !stale) {
              expectedReceived.push(label);
              model.acceptsPrevious = true;
              count("ice:receive:current");
            }
            if (!listening) count(`${kind}:receive:afterRetireOrClose`);
            history.push(
              `=${index}${authenticated ? "" : " unauth"}${stale ? " stale" : ""}`,
            );
            break;
          }
          case "previous": {
            const index = random.int(0, pairs.length);
            connectionDatagramEvent(ice).execute(
              datagramFrom(pairs[index], {
                bytes: Buffer.concat([Buffer.from([22]), Buffer.from(label)]),
                generation: ice.generation - 1,
                fromPreviousSelectedPair: true,
              }),
            );
            const listening = !model.retired && !model.closed;
            if (listening && model.acceptsPrevious) {
              expectedReceived.push(label);
              count(
                acceptsPreviousAtStart
                  ? "ice:previous:accepted"
                  : "ice:previous:acceptedAfterCurrent",
              );
            } else if (listening) {
              count("ice:previous:dropped");
            }
            history.push(`=${index}`);
            break;
          }
        }

        // Assert: 送信先 (ICE / pin した pair / 破棄) と受信がモデルと一致する
        const context = history.join(" ");
        expect(
          ice.sentOnIce.map((b) => b.toString()),
          context,
        ).toEqual(expectedIce);
        for (const [index, { sentOnPair, pair }] of pairs.entries()) {
          expect(
            sentOnPair.map((s) => s.data.toString()),
            context,
          ).toEqual(expectedOnPair[index]);
          for (const { addr } of sentOnPair) {
            expect(addr, context).toEqual(pair.remoteAddr);
          }
        }
        expect(received, context).toEqual(expectedReceived);
      }
      await ops.close();
    },
  );

  test.each(cases)(
    title(
      "F: sameFingerprintSet is true exactly for the same certificate set in any notation, and hasSupportedFingerprint exactly when a supported algorithm has a value",
    ),
    ({ seed }) => {
      const random = seededRandom(seed);
      for (let step = 0; step < steps; step++) {
        // Arrange: 証明書の集合と、その別表記・1 か所だけ違う集合
        const set = certificateSet(random);
        const mutation = random.pick(fingerprintMutations);
        const other = mutateSet(random, set, mutation);
        const left = renotate(random, set);
        const right = renotate(random, set);
        const changed = renotate(random, other);
        const entries = Array.from({ length: random.int(0, 4) }, () =>
          fingerprintEntry(random),
        );

        // Act: 比較と対応 algorithm の判定
        const same = sameFingerprintSet(left, right);
        const differs = sameFingerprintSet(left, changed);
        const supported = hasSupportedFingerprint(
          entries.map(({ fingerprint }) => fingerprint),
        );

        // Assert: 同じ集合は表記によらず true、1 か所違えば false、対応判定は生成時の種類どおり
        const context = JSON.stringify({ left, right, changed, entries });
        expect(same, context).toBe(true);
        expect(differs, context).toBe(false);
        expect(supported, context).toBe(
          entries.some(({ kind }) => kind === "supported"),
        );
        count(`F:${mutation}`);
        count(`F:supported:${supported}`);
      }
    },
  );

  test.each(cases)(
    title(
      "R: a new association's reset drops every readiness milestone, timestamp, SRTP key and permission, and a waiter is released only by a milestone reached again",
    ),
    async ({ seed }) => {
      // Arrange: TransportReadiness と SrtpAccess、それぞれのモデル
      const random = seededRandom(seed);
      const readiness = createReadiness();
      const access = new SrtpAccess();
      const flags = {
        writeReady: false,
        peerAuthenticated: false,
        handshakeComplete: false,
      };
      const times = {
        started: undefined as number | undefined,
        authenticated: undefined as number | undefined,
      };
      const waiters: {
        milestone: keyof typeof flags;
        released: boolean;
        expected: boolean;
      }[] = [];
      const release = (milestone: keyof typeof flags) => {
        for (const waiter of waiters) {
          if (waiter.milestone === milestone && flags[milestone]) {
            if (!waiter.expected) count(`R:released:${milestone}`);
            waiter.expected = true;
          }
        }
      };
      const keys = { session: undefined as unknown, read: false, write: false };
      const sessionsSeen = new Set<unknown>();
      const history: string[] = [];

      for (let step = 0; step < steps; step++) {
        const op = random.pick(readinessOps);
        const now = step + 1;
        history.push(op);

        // Act: 1 操作を適用し、モデルも進める
        switch (op) {
          case "startHandshake":
            readiness.startHandshake(now);
            times.started = now;
            break;
          case "restartAttempt":
            readiness.restartAttempt(now);
            flags.writeReady = false;
            times.started = now;
            times.authenticated = undefined;
            break;
          case "reachWriteReady":
            readiness.reachWriteReady();
            if (!flags.writeReady) {
              flags.writeReady = true;
              release("writeReady");
            }
            break;
          case "authenticatePeer":
            readiness.authenticatePeer(now);
            flags.peerAuthenticated = true;
            times.authenticated = now;
            break;
          case "announcePeerAuthenticated":
            readiness.announcePeerAuthenticated();
            release("peerAuthenticated");
            break;
          case "revokePeerAuthentication":
            readiness.revokePeerAuthentication();
            flags.peerAuthenticated = false;
            times.authenticated = undefined;
            break;
          case "reachHandshakeComplete":
            readiness.reachHandshakeComplete();
            if (!flags.handshakeComplete) {
              flags.handshakeComplete = true;
              release("handshakeComplete");
            }
            break;
          case "waitFor": {
            const milestone = random.pick([
              "writeReady",
              "peerAuthenticated",
              "handshakeComplete",
            ] as const);
            const waiter = {
              milestone,
              released: false,
              expected: flags[milestone],
            };
            waiters.push(waiter);
            void readiness.waitFor(milestone).then(() => {
              waiter.released = true;
            });
            break;
          }
          case "installKeys": {
            const session = access.installKeys(
              fakeDtlsSocket(random.int(1, 200)),
            ).srtp;
            if (keys.session === undefined) {
              expect(sessionsSeen.has(session), history.join(" ")).toBe(false);
              keys.session = session;
              sessionsSeen.add(session);
            }
            break;
          }
          case "updateSrtp": {
            const peerAuthenticated = random.chance(0.5);
            const earlyServerWriteAllowed = random.chance(0.3);
            access.update({ peerAuthenticated, earlyServerWriteAllowed });
            const installed = keys.session !== undefined;
            keys.read = installed && peerAuthenticated;
            keys.write =
              installed && (peerAuthenticated || earlyServerWriteAllowed);
            break;
          }
          case "reset":
            readiness.resetForNewAssociation();
            access.reset();
            flags.writeReady = false;
            flags.peerAuthenticated = false;
            flags.handshakeComplete = false;
            times.started = undefined;
            times.authenticated = undefined;
            keys.session = undefined;
            keys.read = false;
            keys.write = false;
            count(
              `R:reset:${waiters.some((w) => !w.expected) ? "withWaiters" : "noWaiters"}`,
            );
            break;
        }
        await flushMicrotasks();

        // Assert: milestone・時刻・鍵・権限・waiter の解放がモデルと一致する
        const context = history.join(" ");
        expect(readiness.snapshot(), context).toEqual(flags);
        expect(readiness.handshakeStartedAt, context).toBe(times.started);
        expect(readiness.peerAuthenticatedAt, context).toBe(
          times.authenticated,
        );
        expect(
          waiters.map((w) => w.released),
          context,
        ).toEqual(waiters.map((w) => w.expected));
        expect(access.keysInstalled, context).toBe(keys.session !== undefined);
        expect(access.canRead, context).toBe(keys.read);
        expect(access.canWrite, context).toBe(keys.write);
      }
    },
  );

  test.skipIf(seedSelected)(
    "the seeds covered both carriers, every send destination, both previous pair outcomes, every fingerprint mutation and a reset with waiting waiters",
    () => {
      // Assert: 各性質の重要な分岐が一度は出た
      for (const key of [
        "ice:send:ice",
        "ice:send:pinned",
        "ice:send:dropped",
        "sped:send:ice",
        "sped:send:pinned",
        "sped:send:dropped",
        "ice:receive:current",
        "ice:receive:afterRetireOrClose",
        "sped:receive:afterRetireOrClose",
        "ice:previous:accepted",
        "ice:previous:acceptedAfterCurrent",
        "ice:previous:dropped",
        ...fingerprintMutations.map((mutation) => `F:${mutation}`),
        "F:supported:true",
        "F:supported:false",
        "R:reset:withWaiters",
        "R:released:writeReady",
        "R:released:peerAuthenticated",
        "R:released:handshakeComplete",
      ]) {
        expect(coverage.get(key), key).toBeGreaterThan(0);
      }
    },
  );
});

function pickCarrierOp(
  random: SeededRandom,
  kind: CarrierKind,
  model: { selected?: number; retired: boolean; closed: boolean },
): { name: string } {
  const names = [
    "select",
    "select",
    "clear",
    "restart",
    "pin",
    "pin",
    "retire",
    "send",
    "send",
    "send",
    "current",
    "current",
    "previous",
    "previous",
  ];
  if (random.chance(0.03)) return { name: "close" };
  const name = random.pick(names);
  if (kind === "sped") {
    const active = !model.retired && !model.closed;
    // SPED の受信と、選択なし・close 後の送信は retire と無関係な経路なので扱わない。
    if ((name === "current" || name === "previous") && active) {
      return { name: "pin" };
    }
    if (name === "previous") return { name: "current" };
    if (name === "send" && active && model.selected === undefined) {
      return { name: "select" };
    }
    if (name === "send" && model.closed && !model.retired) {
      return { name: "current" };
    }
    if (name === "send" && model.retired && random.chance(0.3)) {
      return { name: "sendMedia" };
    }
  }
  return { name };
}

const readinessOps = [
  "startHandshake",
  "restartAttempt",
  "reachWriteReady",
  "authenticatePeer",
  "announcePeerAuthenticated",
  "revokePeerAuthentication",
  "reachHandshakeComplete",
  "waitFor",
  "waitFor",
  "installKeys",
  "updateSrtp",
  "updateSrtp",
  "reset",
] as const;

const SUPPORTED = ["sha-1", "sha-224", "sha-256", "sha-384", "sha-512"];
const UNSUPPORTED = ["md5", "sha-3", "blake2"];

const hexBytes = (random: SeededRandom, bytes: number) =>
  Array.from({ length: bytes }, () =>
    random.int(0, 256).toString(16).padStart(2, "0").toUpperCase(),
  ).join(":");

/** Distinct (algorithm, value) certificates, in canonical notation. */
function certificateSet(random: SeededRandom): RTCDtlsFingerprint[] {
  const size = random.int(1, 4);
  const set: RTCDtlsFingerprint[] = [];
  while (set.length < size) {
    const entry = {
      algorithm: random.pick(SUPPORTED),
      value: hexBytes(random, random.int(2, 8)),
    };
    if (
      !set.some(
        (e) => e.algorithm === entry.algorithm && e.value === entry.value,
      )
    ) {
      set.push(entry);
    }
  }
  return set;
}

const fingerprintMutations = [
  "add",
  "remove",
  "flipDigit",
  "otherAlgorithm",
] as const;

function mutateSet(
  random: SeededRandom,
  set: RTCDtlsFingerprint[],
  mutation: (typeof fingerprintMutations)[number],
): RTCDtlsFingerprint[] {
  const copy = set.map((entry) => ({ ...entry }));
  const index = random.int(0, copy.length);
  switch (mutation) {
    case "add":
      return [
        ...copy,
        // 長さの違う値なので、どの既存要素とも一致しない。
        { algorithm: random.pick(SUPPORTED), value: hexBytes(random, 9) },
      ];
    case "remove":
      return copy.length > 1
        ? copy.filter((_, i) => i !== index)
        : [{ algorithm: copy[0].algorithm, value: hexBytes(random, 10) }];
    case "flipDigit": {
      const value = copy[index].value;
      const last = value.at(-1)!;
      copy[index].value = `${value.slice(0, -1)}${last === "0" ? "1" : "0"}`;
      return copy;
    }
    case "otherAlgorithm": {
      const algorithm = copy[index].algorithm;
      const replacement = SUPPORTED.filter((a) => a !== algorithm).find(
        (a) =>
          !copy.some((e) => e.algorithm === a && e.value === copy[index].value),
      )!;
      copy[index].algorithm = replacement;
      return copy;
    }
  }
}

function renotate(random: SeededRandom, fingerprints: RTCDtlsFingerprint[]) {
  const rewritten = fingerprints.map(({ algorithm, value }) => ({
    algorithm: random.chance(0.5)
      ? ` ${algorithm.toUpperCase()} `
      : algorithm.toLowerCase(),
    value: random.chance(0.5)
      ? value.replaceAll(":", "").toLowerCase()
      : value.toUpperCase(),
  }));
  if (random.chance(0.5) && rewritten.length > 0) {
    rewritten.push({ ...random.pick(rewritten) });
  }
  return random.chance(0.5) ? rewritten.reverse() : rewritten;
}

function fingerprintEntry(random: SeededRandom): {
  kind: "supported" | "emptyValue" | "unsupported";
  fingerprint: RTCDtlsFingerprint;
} {
  const kind = random.pick(["supported", "emptyValue", "unsupported"] as const);
  switch (kind) {
    case "supported":
      return {
        kind,
        fingerprint: {
          algorithm: random.pick(SUPPORTED).toUpperCase(),
          value: hexBytes(random, 4),
        },
      };
    case "emptyValue":
      return {
        kind,
        fingerprint: {
          algorithm: random.pick(SUPPORTED),
          value: random.pick(["", ":::", " "]),
        },
      };
    case "unsupported":
      return {
        kind,
        fingerprint: {
          algorithm: random.pick(UNSUPPORTED),
          value: hexBytes(random, 4),
        },
      };
  }
}
