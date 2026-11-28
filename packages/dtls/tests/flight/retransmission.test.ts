import { setTimeout as delay } from "node:timers/promises";

import { DtlsClient } from "../../src";
import { HashAlgorithm, SignatureAlgorithm } from "../../src/cipher/const";
import {
  SessionType,
  type SessionTypes,
} from "../../src/cipher/suites/abstract";
import { CipherContext } from "../../src/context/cipher";
import { DtlsContext } from "../../src/context/dtls";
import { SrtpContext } from "../../src/context/srtp";
import { TransportContext } from "../../src/context/transport";
import { Flight5 } from "../../src/flight/client/flight5";
import { Flight4 } from "../../src/flight/server/flight4";
import { Flight6 } from "../../src/flight/server/flight6";
import { ContentType } from "../../src/record/const";
import { certPem, createSilentTransport, keyPem } from "../fixture";
import { RecordingTransport } from "../utils";

describe("flight retransmission", () => {
  test("stops when the socket closes during the handshake", async () => {
    // Arrange: 応答しない相手に ClientHello を送り始めた client。
    const { transport, sent } = createSilentTransport();
    const client = new DtlsClient({
      transport,
      cert: certPem,
      key: keyPem,
      signatureHash: {
        hash: HashAlgorithm.sha256_4,
        signature: SignatureAlgorithm.rsa_1,
      },
    });
    const timers = process
      .getActiveResourcesInfo()
      .filter((t) => t === "Timeout");
    void client.connect().catch(() => undefined);
    await delay(50);
    expect(sent.length).toBe(1);

    // Act: handshake の途中で socket を閉じる。
    client.close();
    await delay(700);

    // Assert: 再送しなくなり、再送待ちの timer も残らない。
    expect(sent.length).toBe(1);
    expect(
      process.getActiveResourcesInfo().filter((t) => t === "Timeout").length,
    ).toBeLessThanOrEqual(timers.length);
  });
});

describe("flight resend for a repeated peer flight", () => {
  /** 共通 Arrange: 送信が必ず失敗する transport と、送信済み flight を持つ context */
  const arrangeFailingResend = (sessionType: SessionTypes, flight: number) => {
    const transport = new RecordingTransport();
    let attempts = 0;
    transport.send = async () => {
      attempts++;
      throw new Error("send failed");
    };
    const dtls = new DtlsContext({ transport } as any, sessionType);
    dtls.flight = flight;
    dtls.lastMessage = [
      [
        {
          type: ContentType.handshake,
          epoch: 0,
          fragment: Buffer.from([0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
        },
      ],
    ];
    const udp = new TransportContext(transport);
    const cipher = new CipherContext(sessionType, certPem, keyPem, {
      hash: HashAlgorithm.sha256_4,
      signature: SignatureAlgorithm.rsa_1,
    });
    return { udp, dtls, cipher, attempts: () => attempts };
  };

  const cases: {
    name: string;
    resend: () => { run: () => Promise<unknown>; attempts: () => number };
  }[] = [
    {
      name: "server Flight4",
      resend: () => {
        const a = arrangeFailingResend(SessionType.SERVER, 4);
        const f = new Flight4(a.udp, a.dtls, a.cipher, new SrtpContext());
        return {
          run: () => f.exec({} as any, {} as any),
          attempts: a.attempts,
        };
      },
    },
    {
      name: "client Flight5",
      resend: () => {
        const a = arrangeFailingResend(SessionType.CLIENT, 5);
        const f = new Flight5(a.udp, a.dtls, a.cipher, new SrtpContext());
        return { run: () => f.exec(), attempts: a.attempts };
      },
    },
    {
      name: "server Flight6",
      resend: () => {
        const a = arrangeFailingResend(SessionType.SERVER, 6);
        const f = new Flight6(a.udp, a.dtls, a.cipher);
        return { run: () => f.exec(), attempts: a.attempts };
      },
    },
  ];

  for (const c of cases) {
    test(`${c.name}: a failing resend is logged, not an unhandled rejection`, async () => {
      // Arrange: unhandledRejection を記録する
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        const { run, attempts } = c.resend();

        // Act: 同じ flight の 2 回目（相手の flight 再送への応答）を実行する
        await run();
        await delay(20);

        // Assert: 再送は試みられ、送信失敗は unhandled rejection にならない
        expect(attempts()).toBe(1);
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });
  }
});
