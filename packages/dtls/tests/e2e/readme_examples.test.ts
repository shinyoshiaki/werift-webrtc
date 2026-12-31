import * as crypto from "node:crypto";
import * as dgram from "node:dgram";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { describe, expect, test } from "vitest";
import type { Transport } from "../../../common/src";
import * as dtls from "../../src";
import { waitUntil } from "../utils";
import {
  createExternalHvrListener,
  createListenerClient,
} from "./externalHvrListener";

/**
 * The connecting examples of README.md, run as they are written there, so an
 * option the README forgets fails here.
 */

/** The only code block of the README that contains `marker`. */
const readmeExample = (marker: string) => {
  const readme = readFileSync(join(__dirname, "../../README.md"), "utf8");
  const blocks = [...readme.matchAll(/^```(?:ts|typescript)\n(.*?)^```$/gms)]
    .map(([, code]) => code)
    .filter((code) => code.includes(marker));
  expect(blocks, marker).toHaveLength(1);
  return blocks[0];
};

/**
 * Run example code with `globals` in scope and return its variables `names`.
 * It imports `werift-dtls` from the sources.
 */
const runExample = async (
  code: string,
  names: string[],
  globals: Record<string, unknown> = {},
) => {
  const { outputText } = transpileModule(code, {
    compilerOptions: {
      module: ModuleKind.CommonJS,
      target: ScriptTarget.ESNext,
    },
  });
  const modules: Record<string, unknown> = {
    "werift-dtls": dtls,
    "node:crypto": crypto,
    "node:dgram": dgram,
  };
  const scope = {
    exports: {},
    require: (name: string) => {
      if (!(name in modules)) throw new Error(`unexpected import: ${name}`);
      return modules[name];
    },
    ...globals,
  };
  const AsyncFunction = (async () => {}).constructor as new (
    ...args: string[]
  ) => (...args: unknown[]) => Promise<any>;
  return new AsyncFunction(
    ...Object.keys(scope),
    `${outputText}\nreturn { ${names.join(", ")} };`,
  )(...Object.values(scope));
};

const freeUdpPort = async () => {
  const socket = dgram.createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  const { port } = socket.address();
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return port;
};

/** The first example, on a free port, with the lines it logs. */
const runFirstExample = async () => {
  const code = readmeExample("const port = 55557;").replace(
    "55557",
    String(await freeUdpPort()),
  );
  const lines: string[] = [];
  const example = await runExample(
    code,
    ["server", "client", "udpTransport", "certPem", "keyPem", "signatureHash"],
    { console: { log: (line: string) => lines.push(line) } },
  );
  return { ...example, lines };
};

describe("README examples", () => {
  test("the DTLS 1.2 example of the README connects and delivers its message", async () => {
    // Act: README 冒頭の例をそのまま実行する（ポートだけ空きポートに替える）
    const { server, client, lines } = await runFirstExample();
    await waitUntil(() => lines.length > 0);

    // Assert: サーバーが "ping" を受け取る
    expect(lines).toEqual(["ping"]);

    await Promise.all([client.close(), server.close()]);
  });

  test("the DTLS 1.3 example of the README connects and delivers its message", async () => {
    // Arrange: 例が前提とする証明書とトランスポートを、冒頭の例から用意する
    const first = await runFirstExample();
    await waitUntil(() => first.lines.length > 0);
    await Promise.all([first.client.close(), first.server.close()]);
    const port = await freeUdpPort();
    const socket = dgram.createSocket("udp4");
    await new Promise<void>((resolve) => socket.bind(port, resolve));

    // Act: DTLS 1.3 の例を実行する
    const received: string[] = [];
    const { server, client } = await runExample(
      readmeExample("hello-1.3").replace(
        "client.onConnect",
        "server.onData.subscribe(received);\nclient.onConnect",
      ),
      ["server", "client"],
      {
        certPem: first.certPem,
        keyPem: first.keyPem,
        signatureHash: first.signatureHash,
        serverTransport: first.udpTransport(socket),
        clientTransport: first.udpTransport(dgram.createSocket("udp4"), [
          "127.0.0.1",
          port,
        ]),
        received: (data: Buffer) => received.push(data.toString()),
      },
    );
    await waitUntil(() => received.length > 0);

    // Assert: DTLS 1.3 で接続し、サーバーがメッセージを受け取る
    expect(client.isDtls13).toBe(true);
    expect(received).toEqual(["hello-1.3"]);

    await Promise.all([client.close(), server.close()]);
  });

  test("the external HelloVerifyRequest listener example of the README connects a DtlsClient", async () => {
    // Arrange: README の mint / verify / createServer をそのまま使うリスナーを用意する
    const { mintCookie, verifyCookie, secret, createServer } = await runExample(
      readmeExample("verifyHelloVerifyCookie: verifyCookie(secret)"),
      ["mintCookie", "verifyCookie", "secret", "createServer"],
    );
    const listener = await createExternalHvrListener({
      cookies: {
        mint: (peerKey, clientHello) =>
          mintCookie(secret, peerKey, clientHello),
        verify: verifyCookie(secret),
      },
      newServer: ({ transport }: { transport: Transport }) =>
        createServer(transport),
    });
    const { client, seen } = await createListenerClient(listener.address);

    // Act: 接続し、双方向に送る
    client.connect().catch(() => {});
    await waitUntil(
      () => seen.connected && [...listener.servers.values()][0]?.connected,
    );
    const [server] = [...listener.servers.values()];
    const serverData: string[] = [];
    server?.onData.subscribe((data) => serverData.push(data.toString()));
    await client.send(Buffer.from("ping"));
    await server?.send(Buffer.from("pong"));
    await waitUntil(() => serverData.length > 0 && seen.data.length > 0);

    // Assert: リスナーの HVR を経て接続し、データが双方向に届く
    expect(seen.connected).toBe(true);
    expect(listener.seen.helloVerifyRequests).toBeGreaterThan(0);
    expect(serverData).toEqual(["ping"]);
    expect(seen.data.map(String)).toEqual(["pong"]);

    await Promise.all([client.close(), listener.close()]);
  });
});
