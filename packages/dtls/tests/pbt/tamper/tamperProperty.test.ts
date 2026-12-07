import { X509Certificate } from "node:crypto";
import { describe, expect, test } from "vitest";

import { propertySeeds, seededRandom } from "../../../../pbt/src";
import { DtlsAlertError } from "../../../src";
import { AlertDesc } from "../../../src/record/const";
import { DtlsVersion } from "../../../src/version";
import {
  certificateOptions,
  createDtlsPair,
  mismatchedKeyPem,
  observeDtlsPair,
  waitUntil,
} from "../../utils";
import {
  applyTamper,
  drawTamperScenario,
  TAMPER_KINDS,
  type TamperKind,
} from "./generator";

/**
 * DTLS 1.2 peer authentication under a random tamper (RFC 5246 §7.4.3,
 * §7.4.8, §7.4.9): for a random certificate type, extended master secret and
 * `certificateRequest`, with verifiers that accept only the expected
 * certificate, one side signs with a key other than its certificate's, or one
 * byte is flipped in a random place of the ServerKeyExchange,
 * CertificateVerify, ServerHello random / session_id, server Certificate or a
 * sender's Finished verify_data:
 * - the side that checks the tampered bytes never connects (the server already
 *   counts itself connected after its own Finished, so only a tampered server
 *   Finished may leave it connected until the client's fatal alert ends it),
 *   the other side never connects either, and no application data is
 *   delivered;
 * - each side reports at most one error, every error is a fatal
 *   `DtlsAlertError` with an authentication-failure description, and at least
 *   one side sent it.
 * A byte flipped once in the encrypted Finished record is the control: the
 * record fails AEAD, the genuine retransmission completes the handshake and
 * both sides connect without error.
 *
 * CI runs `WERIFT_DTLS_TAMPER_SEEDS` (default 16) seeds from
 * `WERIFT_DTLS_TAMPER_SEED` (default 1); real time, so it keeps the package
 * retry. A failing title prints the replay environment.
 */
describe("DTLS 1.2 handshake with one tampered byte (property)", () => {
  const { cases, title, seedSelected } = propertySeeds("WERIFT_DTLS_TAMPER", {
    seeds: 16,
  });
  const ALLOWED = new Set<number>([
    AlertDesc.DecryptError,
    AlertDesc.IllegalParameter,
    AlertDesc.DecodeError,
    AlertDesc.HandshakeFailure,
    AlertDesc.UnexpectedMessage,
    AlertDesc.UnsupportedCertificate,
    AlertDesc.BadCertificate,
    AlertDesc.InsufficientSecurity,
  ]);
  const exercised = new Map<TamperKind, number>();

  test.each(cases)(
    title(
      "refuses every tampered authenticated byte and recovers from a dropped Finished record",
    ),
    async ({ seed }) => {
      // Arrange: 乱数で選んだ構成のペアに、乱数で選んだ 1 か所の改ざんを仕込む
      const scenario = drawTamperScenario(seededRandom(seed));
      exercised.set(scenario.kind, (exercised.get(scenario.kind) ?? 0) + 1);
      const certs = certificateOptions(scenario.certificate);
      const expected = new X509Certificate(certs.cert).raw;
      const verifyRemoteCertificate = (cert: Buffer) => cert.equals(expected);
      const common = {
        ...certs,
        extendedMasterSecret: scenario.extendedMasterSecret,
        protocolVersions: [DtlsVersion.V1_2],
        verifyRemoteCertificate,
      };
      const keyOf = (mismatch: boolean) =>
        mismatch ? mismatchedKeyPem(scenario.certificate) : certs.key;
      const pair = createDtlsPair({
        client: {
          ...common,
          key: keyOf(scenario.kind === "clientKeyMismatch"),
        },
        server: {
          ...common,
          key: keyOf(scenario.kind === "serverKeyMismatch"),
          certificateRequest: scenario.certificateRequest,
          verifyRemoteCertificate: scenario.certificateRequest
            ? verifyRemoteCertificate
            : undefined,
        },
      });
      applyTamper(scenario, pair);
      const seen = observeDtlsPair(pair);

      try {
        // Act: ハンドシェイクを始め、両側の接続か、両側のエラーを待つ
        void pair.client.connect().catch(() => {});
        await waitUntil(
          () =>
            (seen.clientConnected && seen.serverConnected) ||
            (seen.clientErrors.length > 0 && seen.serverErrors.length > 0),
          6_000,
        );
        await new Promise((r) => setTimeout(r, 200));

        if (scenario.kind === "finishedCiphertextOnce") {
          // Assert: 復号できない Finished は使われず、正規の再送で両側がエラーなく接続する
          expect([...seen.clientErrors, ...seen.serverErrors]).toEqual([]);
          expect(seen.clientConnected && seen.serverConnected).toBe(true);
          return;
        }
        // Assert: client は接続しない。server は自分の Finished を送った時点で接続済みに
        // なるため、server の Finished が改ざんされたときだけ接続しうるが、client の
        // fatal alert を受けて終わる。アプリケーションデータはどちらにも届かない
        expect(seen.clientConnected).toBe(false);
        if (scenario.kind === "serverFinishedVerifyData") {
          expect(seen.serverErrors).toHaveLength(1);
          expect(pair.server.terminated).toBe(true);
        } else {
          expect(seen.serverConnected).toBe(false);
        }
        expect([...seen.clientData, ...seen.serverData]).toEqual([]);
        // Assert: 各側のエラーは高々 1 件で、すべて認証失敗の fatal alert、少なくとも 1 側が送った
        expect(seen.clientErrors.length).toBeLessThanOrEqual(1);
        expect(seen.serverErrors.length).toBeLessThanOrEqual(1);
        const errors = [...seen.clientErrors, ...seen.serverErrors];
        for (const error of errors) {
          expect(error).toBeInstanceOf(DtlsAlertError);
          expect(ALLOWED.has((error as DtlsAlertError).description)).toBe(true);
        }
        expect(
          errors.some((e) => (e as DtlsAlertError).source === "local"),
        ).toBe(true);
      } finally {
        await pair.client.close().catch(() => {});
        await pair.server.close().catch(() => {});
      }
    },
    15_000,
  );

  test.skipIf(seedSelected)("the seeds exercised most tamper kinds", () => {
    // Assert: 乱択が改ざんの種類の大半を実際に通った（CI の既定 seed 数で 6 種類以上）
    expect(exercised.size).toBeGreaterThanOrEqual(
      Math.min(6, TAMPER_KINDS.length),
    );
  });
});
