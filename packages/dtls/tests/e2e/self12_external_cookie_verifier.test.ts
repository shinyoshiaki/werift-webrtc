import { expect, test, vi } from "vitest";
import { UdpTransport } from "../../../common/src";
import { DtlsServer } from "../../src";
import {
  build12ClientHello,
  certPem,
  chAsAssembled,
  fixedClientRandom,
  keyPem,
  rsaSignatureHash,
} from "../fixture";

const peer: [string, number] = ["198.51.100.1", 10001];

async function setup(
  verifyHelloVerifyCookie?: (
    cookie: Buffer,
    context: { peerKey: string; clientHello: Buffer },
  ) => boolean,
) {
  const transport = await UdpTransport.init("udp4");
  const server = new DtlsServer({
    peerIdentityMode: "datagram-address",
    transport,
    cert: certPem,
    key: keyPem,
    signatureHash: rsaSignatureHash,
    verifyHelloVerifyCookie,
  });
  let flight4 = 0;
  transport.send = async () => {
    if ((server as any).dtls.flight === 4) flight4 += 1;
  };
  return {
    server,
    transport,
    flight4: () => flight4,
  };
}

test("verifyHelloVerifyCookie: a cookie the application accepts reaches Flight4 without a cookie minted by werift", async () => {
  // Arrange
  const seen: Array<{ cookie: Buffer; peerKey: string }> = [];
  const { server, transport, flight4 } = await setup((cookie, context) => {
    seen.push({ cookie, peerKey: context.peerKey });
    return true;
  });
  const external = Buffer.from("cookie-made-outside-werift-32by!");

  // Act: Flight4 は応答待ちで終わらないので await しない
  void (server as any).handleHandshakes(
    chAsAssembled(
      build12ClientHello({
        cookie: external,
        random: fixedClientRandom(),
      }),
    ),
    peer,
  );
  await vi.waitFor(() => expect(flight4()).toBeGreaterThan(0));

  // Assert: 外部の cookie が検証関数に渡され、association が commit される
  expect(seen).toHaveLength(1);
  expect(seen[0].cookie.equals(external)).toBe(true);
  expect((server as any).dtls.clientHelloCommitted).toBe(true);

  server.close();
  await transport.close().catch(() => {});
}, 15_000);

test("verifyHelloVerifyCookie: a cookie the application rejects is re-challenged and never reaches Flight4", async () => {
  // Arrange
  const { server, transport, flight4 } = await setup(() => false);

  // Act
  await (server as any).handleHandshakes(
    chAsAssembled(
      build12ClientHello({
        cookie: Buffer.from("not-accepted"),
        random: fixedClientRandom(),
      }),
    ),
    peer,
  );

  // Assert: HelloVerifyRequest だけで、association は commit されない
  expect(flight4()).toBe(0);
  expect((server as any).dtls.clientHelloCommitted).toBeFalsy();

  server.close();
  await transport.close().catch(() => {});
}, 15_000);

test("without verifyHelloVerifyCookie the built-in cookie check still rejects a foreign cookie", async () => {
  // Arrange
  const { server, transport, flight4 } = await setup();

  // Act
  await (server as any).handleHandshakes(
    chAsAssembled(
      build12ClientHello({
        cookie: Buffer.from("not-minted-by-werift"),
        random: fixedClientRandom(),
      }),
    ),
    peer,
  );

  // Assert
  expect(flight4()).toBe(0);

  server.close();
  await transport.close().catch(() => {});
}, 15_000);
