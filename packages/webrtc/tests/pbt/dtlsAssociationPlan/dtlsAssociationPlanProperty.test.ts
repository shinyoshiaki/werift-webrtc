import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  type SeededRandom,
  seededRandom,
} from "../../../../pbt/src";
import { planDtlsAssociation } from "../../../src/negotiation/dtlsAssociationPlan";
import type { MediaDescription } from "../../../src/sdp";
import type { RTCDtlsTransport } from "../../../src/transport/dtls";
import type { RTCDtlsFingerprint } from "../../../src/transport/dtls-certificate";
import {
  hasSupportedFingerprint,
  sameFingerprintSet,
} from "../../../src/transport/dtls-fingerprint";

/**
 * Property of `planDtlsAssociation` (issue 927, RFC 8842 section 3.1) over
 * random fingerprints, ICE credentials, description types, DTLS roles and
 * transport states.
 *
 * CI runs `WERIFT_DTLS_ASSOCIATION_PLAN_SEEDS` (default 100) seeds from
 * `WERIFT_DTLS_ASSOCIATION_PLAN_SEED` (default 1),
 * `WERIFT_DTLS_ASSOCIATION_PLAN_STEPS` (default 50) inputs each. A failing
 * title prints the replay environment.
 */

type Role = "auto" | "client" | "server";
type State = "new" | "connecting" | "connected" | "closed" | "failed";
const hex = (random: SeededRandom, bytes: number) =>
  Array.from({ length: bytes }, () =>
    random.int(0, 256).toString(16).padStart(2, "0").toUpperCase(),
  ).join(":");

function certificateFingerprints(random: SeededRandom): RTCDtlsFingerprint[] {
  const all = [
    { algorithm: "sha-256", value: hex(random, 32) },
    { algorithm: "sha-384", value: hex(random, 48) },
    { algorithm: "sha-512", value: hex(random, 64) },
  ];
  return all.filter((_, index) => index === 0 || random.chance(0.3));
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

const proposals = [
  "same",
  "renotated",
  "other",
  "empty",
  "unsupported",
  "unsupportedOnly",
] as const;
type Proposal = (typeof proposals)[number];

function propose(
  random: SeededRandom,
  kind: Proposal,
  live: RTCDtlsFingerprint[],
): RTCDtlsFingerprint[] {
  switch (kind) {
    case "same":
      return live.map((f) => ({ ...f }));
    case "renotated":
      return renotate(random, live);
    case "other":
      return certificateFingerprints(random);
    case "empty":
      return [];
    case "unsupported":
      return [
        { algorithm: "md5", value: hex(random, 16) },
        { algorithm: "sha-256", value: random.chance(0.5) ? "" : ":::" },
      ];
    case "unsupportedOnly":
      return [{ algorithm: "sha-3", value: hex(random, 32) }];
  }
}

function fakeTransport({
  live,
  state,
  role,
  ice,
}: {
  live: RTCDtlsFingerprint[];
  state: State;
  role: Role;
  ice: { usernameFragment: string; password: string };
}) {
  return {
    remoteDtlsParameters: { fingerprints: live, role: "auto" },
    state,
    role,
    iceTransport: { getRemoteParameters: () => ice },
  } as unknown as RTCDtlsTransport;
}

describe(
  "DTLS association plan of a remote description (property)",
  propertyOptions(),
  () => {
    const { cases, seedSelected, steps, title } = propertySeeds(
      "WERIFT_DTLS_ASSOCIATION_PLAN",
      { seeds: 100, steps: 50 },
    );
    const coverage = new Map<string, number>();
    const count = (key: string) =>
      coverage.set(key, (coverage.get(key) ?? 0) + 1);

    test.each(cases)(
      title(
        "a new association needs an offer / answer, new ICE credentials and a supported fingerprint; anything else develop rejected stays rejected",
      ),
      ({ seed }) => {
        const random = seededRandom(seed);
        for (let step = 0; step < steps; step++) {
          // Arrange: 現在の association と相手の DTLS / ICE パラメータ
          const live = certificateFingerprints(random);
          const kind = random.pick(proposals);
          const fingerprints = propose(random, kind, live);
          const state = random.pick<State>([
            "connected",
            "connected",
            "connecting",
            "new",
            "failed",
            "closed",
          ]);
          const role = random.pick<Role>(["client", "server", "auto"]);
          const remoteRole = random.pick<Role>(["client", "server", "auto"]);
          const type = random.pick(["offer", "answer", "pranswer"] as const);
          const liveIce = { usernameFragment: "live", password: "livepass" };
          const iceChanged = random.chance(0.5);
          const describesTransport = random.chance(0.75);
          const media = {
            dtlsParams: { fingerprints, role: remoteRole },
            iceParams: iceChanged
              ? { usernameFragment: "next", password: "nextpass" }
              : { ...liveIce },
          } as unknown as MediaDescription;
          const transport = fakeTransport({
            live,
            state,
            role,
            ice: liveIce,
          });

          // Act: 判定を出す
          const decision = planDtlsAssociation(
            transport,
            media,
            type,
            describesTransport,
          );

          // Assert: 判定の性質 (title の通り) を検査する
          const context = JSON.stringify({
            live,
            fingerprints,
            kind,
            state,
            role,
            remoteRole,
            type,
            iceChanged,
            describesTransport,
            decision,
          });
          const running = state === "connecting" || state === "connected";
          const same = sameFingerprintSet(live, fingerprints);
          const supported = hasSupportedFingerprint(fingerprints);
          count(`${decision.kind}`);
          count(`${kind}:${decision.kind}`);
          if (decision.kind === "newAssociation") {
            expect(running, context).toBe(true);
            expect(type, context).not.toBe("pranswer");
            expect(iceChanged, context).toBe(true);
            expect(supported, context).toBe(true);
            expect(fingerprints.length, context).toBeGreaterThan(0);
          }
          if (
            state === "connected" &&
            !same &&
            describesTransport &&
            decision.kind !== "reject"
          ) {
            expect(decision.kind, context).toBe("newAssociation");
            expect(iceChanged && supported, context).toBe(true);
          }
          if (running && describesTransport && !same && !supported) {
            expect(decision.kind, context).toBe("reject");
          }
          if (running && describesTransport && !same && type === "pranswer") {
            expect(decision.kind, context).toBe("reject");
          }
          if (kind === "same" || kind === "renotated") {
            expect(same, context).toBe(true);
            expect(decision.kind, context).not.toBe("reject");
            const roleChanges =
              remoteRole !== "auto" &&
              role !== "auto" &&
              (remoteRole === "client" ? "server" : "client") !== role;
            const expected =
              running &&
              iceChanged &&
              describesTransport &&
              type !== "pranswer" &&
              roleChanges
                ? "newAssociation"
                : "reuse";
            expect(decision.kind, context).toBe(expected);
          }
          if (!describesTransport) expect(decision.kind, context).toBe("reuse");
          count(`describes:${describesTransport}:${decision.kind}`);
          if (!running) expect(decision.kind, context).toBe("reuse");
        }
      },
    );

    test.skipIf(seedSelected)(
      "the seeds covered every decision and every kind of proposed fingerprints",
      () => {
        // Assert: 全判定と全提案の種類が出た
        for (const kind of ["reuse", "newAssociation", "reject"]) {
          expect(coverage.get(kind), kind).toBeGreaterThan(0);
        }
        for (const kind of proposals) {
          expect(
            [...coverage.keys()].some((key) => key.startsWith(`${kind}:`)),
            kind,
          ).toBe(true);
        }
        expect(
          coverage.get("renotated:newAssociation"),
          "renotated",
        ).toBeGreaterThan(0);
        expect(coverage.get("describes:false:reuse"), "moved").toBeGreaterThan(
          0,
        );
        expect(coverage.get("empty:reject"), "empty").toBeGreaterThan(0);
        expect(
          coverage.get("unsupported:reject"),
          "unsupported",
        ).toBeGreaterThan(0);
      },
    );
  },
);
