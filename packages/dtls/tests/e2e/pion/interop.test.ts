import { type ChildProcessWithoutNullStreams, spawn } from "child_process";
import { existsSync } from "fs";
import { join } from "path";
import { describe, expect, test } from "vitest";
import { UdpTransport } from "../../../../common/src";
import { DtlsClient, DtlsVersion } from "../../../src";
import { certPem, keyPem } from "../../fixture";
import { sentHelloShapeSequence, sentHelloShapes } from "../../utils";

/**
 * werift's dual-stack client [1.3, 1.2] on raw UDP (datagram-address) against
 * the pion/dtls DTLS 1.2 echo servers in `server/` (versions pinned in
 * `server/go.mod`). `npm run test:pion:docker` builds them; locally, set
 * `WERIFT_PION_DTLS_BIN_DIR` to a directory with `pion-dtls-echo-v3` /
 * `pion-dtls-echo-v2`. `WERIFT_REQUIRE_PION_DTLS=1` fails instead of skipping
 * when they are missing.
 */
const binDir = process.env.WERIFT_PION_DTLS_BIN_DIR ?? join(__dirname, "bin");
const requireHarness = process.env.WERIFT_REQUIRE_PION_DTLS === "1";
const servers = [
  { name: "pion/dtls v3.1.16", bin: join(binDir, "pion-dtls-echo-v3") },
  { name: "pion/dtls v2.2.12", bin: join(binDir, "pion-dtls-echo-v2") },
];
const hasHarness = servers.every((s) => existsSync(s.bin));
const describePion = hasHarness || requireHarness ? describe : describe.skip;

/** Start a pion echo server and resolve its UDP port and its JSON events. */
const startPionServer = async (bin: string) => {
  const child: ChildProcessWithoutNullStreams = spawn(bin, [], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const events: Record<string, unknown>[] = [];
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += d.toString();
  });
  const port = await new Promise<number>((resolve, reject) => {
    let buffered = "";
    child.stdout.on("data", (d) => {
      buffered += d.toString();
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines.filter((l) => l.trim())) {
        const event = JSON.parse(line);
        events.push(event);
        if (typeof event.port === "number") resolve(event.port);
      }
    });
    child.once("exit", (code) =>
      reject(new Error(`pion server exited ${code}: ${stderr}`)),
    );
    child.once("error", reject);
  });
  return { child, port, events, stderr: () => stderr };
};

describePion(
  "e2e/pion dual-stack client on raw UDP × pion/dtls DTLS 1.2 server",
  () => {
    test.each(servers)(
      "werift dual-stack client [1.3, 1.2] connects to a $name server, which ignores a message_seq 0 cookie ClientHello, by promoting it to message_seq 1 once",
      async ({ bin }) => {
        // Arrange: pion/dtls の DTLS 1.2 echo server と、素の UDP の dual-stack client
        const server = await startPionServer(bin);
        const transport = await UdpTransport.init("udp4");
        transport.rinfo = { address: "127.0.0.1", port: server.port };
        const sent: Buffer[] = [];
        const send = transport.send.bind(transport);
        transport.send = (data, addr) => {
          sent.push(Buffer.from(data));
          return send(data, addr);
        };
        const client = new DtlsClient({
          transport,
          cert: certPem,
          key: keyPem,
          protocolVersions: [DtlsVersion.V1_3, DtlsVersion.V1_2],
          extendedMasterSecret: true,
        });
        const errors: Error[] = [];
        client.onError.subscribe((e) => errors.push(e));
        try {
          // Act: 接続し、メッセージを送って echo を受け取る
          const echoed = new Promise<string>((resolve) =>
            client.onData.subscribe((d) => resolve(d.toString())),
          );
          const connected = client.onConnect.asPromise();
          void client.connect().catch((e) => errors.push(e));
          await Promise.race([
            connected,
            new Promise((_, reject) =>
              setTimeout(
                () =>
                  reject(
                    new Error(
                      `connect timeout: ${JSON.stringify(sentHelloShapeSequence(sent))} ${server.stderr()}`,
                    ),
                  ),
                15_000,
              ),
            ),
          ]);
          await client.send(Buffer.from("hello-werift"));
          const reply = await Promise.race([
            echoed,
            new Promise<string>((_, reject) =>
              setTimeout(() => reject(new Error("echo timeout")), 5_000),
            ),
          ]);

          // Assert: message_seq 0 の cookie 付き ClientHello の後、1 回だけ message_seq 1
          // に上げて DTLS 1.2 で接続し、echo が返る
          const shapes = sentHelloShapeSequence(sent);
          expect(sentHelloShapes(sent)).toEqual([
            "0:false",
            "0:true",
            "1:true",
          ]);
          expect(
            shapes.slice(shapes.indexOf("1:true")).includes("0:true"),
          ).toBe(false);
          expect(client.isDtls13).toBe(false);
          expect(reply).toBe("pion:hello-werift");
          expect(server.events.some((e) => e.event === "connected")).toBe(true);
          expect(errors).toEqual([]);
        } finally {
          client.close();
          server.child.kill();
        }
      },
      30_000,
    );
  },
);

if (!hasHarness && !requireHarness) {
  test("pion/dtls harness skipped (npm run test:pion:docker)", () => {
    // Assert: バイナリがないので skip する
    console.info(`[pion] skipped: no pion-dtls-echo binaries in ${binDir}`);
    expect(hasHarness).toBe(false);
  });
}
