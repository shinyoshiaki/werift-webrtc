import { spawn } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import type { Address, Transport } from "../../common/src";
import { randomPort, UdpTransport } from "../../common/src";
import type { SrtpProfile } from "../../rtp/src/srtp/const";
import { DtlsClient, DtlsServer, DtlsVersion } from "../src";
import {
  CipherSuite,
  HashAlgorithm,
  NamedCurveAlgorithm,
  SignatureAlgorithm,
  type SignatureHash,
} from "../src/cipher/const";
import { generateKeyPair } from "../src/cipher/namedCurve";
import { SessionType } from "../src/cipher/suites/abstract";
import { Dtls13Connection } from "../src/engine/v1_3/connection";
import { HandshakeType } from "../src/handshake/const";
import { EllipticCurves } from "../src/handshake/extensions/ellipticCurves";
import { ExtendedMasterSecret } from "../src/handshake/extensions/extendedMasterSecret";
import { KeyShare } from "../src/handshake/extensions/keyShare";
import { Signature } from "../src/handshake/extensions/signature";
import { SignatureAlgorithms } from "../src/handshake/extensions/signatureAlgorithms";
import { SupportedVersions } from "../src/handshake/extensions/supportedVersions";
import { UseSRTP } from "../src/handshake/extensions/useSrtp";
import { ClientHello } from "../src/handshake/message/client/hello";
import { ServerHelloVerifyRequest } from "../src/handshake/message/server/helloVerifyRequest";
import { DtlsRandom } from "../src/handshake/random";
import { ContentType } from "../src/record/const";
import { FragmentedHandshake } from "../src/record/message/fragment";
import { serializePlaintextRecord } from "../src/record/v1_3/record";
import type { Options } from "../src/socket";
import { DTLS_1_3_VERSION, WireVersion } from "../src/version";

export const certPem = `-----BEGIN CERTIFICATE-----
MIIDETCCAfkCFEtWAs2R7xuwFvkze6b7C0mNodXKMA0GCSqGSIb3DQEBCwUAMEUx
CzAJBgNVBAYTAkFVMRMwEQYDVQQIDApTb21lLVN0YXRlMSEwHwYDVQQKDBhJbnRl
cm5ldCBXaWRnaXRzIFB0eSBMdGQwHhcNMjAwNTE3MDQxMTIwWhcNMzAwNTE1MDQx
MTIwWjBFMQswCQYDVQQGEwJBVTETMBEGA1UECAwKU29tZS1TdGF0ZTEhMB8GA1UE
CgwYSW50ZXJuZXQgV2lkZ2l0cyBQdHkgTHRkMIIBIjANBgkqhkiG9w0BAQEFAAOC
AQ8AMIIBCgKCAQEArFIXTH4jpYsXOTfxqCU2N6O7HineJk/UXR0N5Thf15fJC29x
Uhs7VhnJJWNDGoTCn+bPa4DYe5DDp96XH8t+yj4zgc4HptSne3FNHBYytFvYPP3L
aqlBKsuBoW6vCUmGYCEAAYxakAySxCfwS6q8w/a/L9qdSN0YaIldvhqRpceWRX1L
EqCt3eX+p2DZq8u9Gg9out9pAU4g5WkmXDhJGv7okekZ2lvmgmk7pYqG+qtDCg9q
+v/Y5bBsh3MMwwZv4BQ+4+iWcqBEzLrWe+gq4Zw6cVs06ytnWxoBTTxE2VeXJZt2
5l2to4Ql+eulD7M2KACPcR4XoefhIjl1/w4kqQIDAQABMA0GCSqGSIb3DQEBCwUA
A4IBAQBK3tyv1r3mMBxgHb3chNDtoqcdMQH4eznLQwKKvD/N6FLpDIoRL8BBShFa
v5P+MWpsAzn9PpMxDLIJlzmJKcgxh/dA+CC8rj5Zdiyepzs8V5jMz9lL5htJeN/b
nGn2BjuUqyzwlIKmiQADnhYxcD7gOJzfnXGrYPxnQoRujocnSrrgPyYfS08bDaP8
lnEvp3yUlo4uRDqs24V+SdDfOSBGaSAlMjtugHc/GAN2jE1IOLbWGv2XJm0FL5IT
B8GwHtA40Ar2XRQJdJhGkoMARqcOPbXKLy3EOUEMHbNAvwu+smqqn22zC0btKP39
AtQOdUkFbpbYBfEjOzp2AtgUk1W+
-----END CERTIFICATE-----
`;

export const keyPem = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCsUhdMfiOlixc5
N/GoJTY3o7seKd4mT9RdHQ3lOF/Xl8kLb3FSGztWGcklY0MahMKf5s9rgNh7kMOn
3pcfy37KPjOBzgem1Kd7cU0cFjK0W9g8/ctqqUEqy4Ghbq8JSYZgIQABjFqQDJLE
J/BLqrzD9r8v2p1I3RhoiV2+GpGlx5ZFfUsSoK3d5f6nYNmry70aD2i632kBTiDl
aSZcOEka/uiR6RnaW+aCaTuliob6q0MKD2r6/9jlsGyHcwzDBm/gFD7j6JZyoETM
utZ76CrhnDpxWzTrK2dbGgFNPETZV5clm3bmXa2jhCX566UPszYoAI9xHheh5+Ei
OXX/DiSpAgMBAAECggEAbFERmiBz8bvzdiEHQuVZJjJCDVzN6hEl8P2xXVNJU3By
jECZ372EV8PPnzO82292EyL3YKDV8x31DpEpN3Anm6Lrp31FbAWh3UND8BK3/oz4
6KWzdrE7aFYRftLfLZxM3iIAKfj6eC+fFbPxJO8GxrtURBVL5qArlpI6HaP/x08c
ovRF7HBCRIBUHpqmkYBOT1hzj+XT/1IfMRTb2XUKUJOVGYZ6GkG4OuQV7U61LJW9
GniuYOlw9SIMgsiMYv+7iwLEgLU4DxCP+3Qmw2N9hzQsNBtvJRmAXUfxE+5bVslM
LgKq+Pw6zFyS70fWXsnFQ+dKjYTXuvJz1DD9pj1MnQKBgQDY/2qw+58j6OQ85Ilh
y9I+T+zZfHvtQfutWQ0A5fRrOlL3Bk5v9q061PXPokpFom8DVkOzGUxnBuloWZyc
MNcgnW/PhsUiXQfKiZtaZQUyijI2ujOHu358xmNbiQkrS2IqEiZQlGTMQsjdqTu1
CgeIWGZ4a0WMwHOp0qyPt8SSTwKBgQDLSvnxs5Z3sDkHlf6BdnMWGtkxjD7oCaHq
0BCfsjpfYxFjd0+MAzCtjOxKxqN23F2FuwF5K0LkMSYGAdIxvAAaIRbRvXzJQA3s
Fxy2NwzsdI+u8AZUKZM98p3WboajOeyiC5D73a6O4owFQc/AQTpg728+0hi3bSns
yMfuOzzzhwKBgCmgdbsVyeV9m6sCvEgCbYZ+lpTyCGPvMHSEjLYLZuPbAGda0lkw
HPMYPz9hhpXtHxaoybvlsn5hGQ1ng1+DDwG2sehBljeNWR1FYIPqtSCI2jEdbx0u
nokZFZ5Nn3CquV4QtUDn9p4ogZfkCwwjrGY/bwjSqzjhAk8lluzK9+6JAoGBAJ4e
fPWv91K0sEbkNYZAuRbyXwiYyrzz8QqQNr3fhGN4zKeOv0JpoMz8FTW79pyWne9M
GsNCEM8oIyj89Z5VWcb5AaS1O3/U4H9HIr/fZZ/ssW0hp+qCQ9IlCPsmEHaYsSMA
2A3uyLy+HKZiH9KraVrIIMC97ReOQtO2/zqevLO1AoGAImV+zywDZEzCRckhaKPB
zZn2vq3xNVGjFU8uEQao+bFauDTlfg6ER9YXrKSZi0LZnO7ceyIrRbAJad9jmhJf
v5/QTK1BlvJ52UxGn2C+SQVK7ZLO5U+lnrLJ8DmW4z7/hmK+VK7g27GxIbqVn75v
MRWZMFdB3hM1ZJ3myUyE8qw=
-----END PRIVATE KEY-----
`;

/** P-256 ECDSA server/client certificate (self-signed) for CertificateVerify E2E. */
export const ecdsaP256CertPem = `-----BEGIN CERTIFICATE-----
MIIBgTCCASegAwIBAgIUWPl9ezaAwooN0W/noF6nMqO27+UwCgYIKoZIzj0EAwIw
FjEUMBIGA1UEAwwLd2VyaWZ0LXAyNTYwHhcNMjYwODA5MDY0NzUxWhcNMzYwODA2
MDY0NzUxWjAWMRQwEgYDVQQDDAt3ZXJpZnQtcDI1NjBZMBMGByqGSM49AgEGCCqG
SM49AwEHA0IABHlUI1X8d3RCb9d7LO1e+XhQWCkPfiIv0UPVtjiWWce3qviPLrlz
3W0KhJ3dN2QM2bCHtpaIq0W4ElQ1BceywKmjUzBRMB0GA1UdDgQWBBSg3E14VfdS
7jurKvZOT2XPzGnoXDAfBgNVHSMEGDAWgBSg3E14VfdS7jurKvZOT2XPzGnoXDAP
BgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCIQCe3OhPB504FbF9OnP2
Z6tBZslb1Ns5zweEKJ9pxERCrAIgC8fWPv+znOXnm7zr3/yQcPZsEG4OOBz0Q8SU
n8Oal40=
-----END CERTIFICATE-----
`;

export const ecdsaP256KeyPem = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgge5orEw2sT5d8HA5
NnKAgw1SjU1EaS/sHrQ6RXEiuSKhRANCAAR5VCNV/Hd0Qm/XeyztXvl4UFgpD34i
L9FD1bY4llnHt6r4jy65c91tCoSd3TdkDNmwh7aWiKtFuBJUNQXHssCp
-----END PRIVATE KEY-----
`;

/** P-384 ECDSA key material — must fail ecdsa_secp256r1_sha256 negotiation. */
export const ecdsaP384CertPem = `-----BEGIN CERTIFICATE-----
MIIBvzCCAUSgAwIBAgIUDHFqVeDzyukj2QfNsPAKpLfoPLAwCgYIKoZIzj0EAwIw
FjEUMBIGA1UEAwwLd2VyaWZ0LXAzODQwHhcNMjYwODA5MDY0NzUxWhcNMzYwODA2
MDY0NzUxWjAWMRQwEgYDVQQDDAt3ZXJpZnQtcDM4NDB2MBAGByqGSM49AgEGBSuB
BAAiA2IABDgJ0Eblp++FJHgz0Pnli6B+uEnag1DHDXjgRa3iueDiUDhAI1Br4dKe
QVbHDLMmZ3jhIQ4E7UvitkC3BWk5sCCrytT5wD0N7K9vgFNgY7SCsm3N+VPrIyId
EwRxGLIVWaNTMFEwHQYDVR0OBBYEFHN3qcdjB7USDsqqLpd/7lw4RCfgMB8GA1Ud
IwQYMBaAFHN3qcdjB7USDsqqLpd/7lw4RCfgMA8GA1UdEwEB/wQFMAMBAf8wCgYI
KoZIzj0EAwIDaQAwZgIxAKgfPBYQMThxostuFLyMRb2cS+RYYxenD3UmFlDb7AtK
EmXrhKnqVxdr7mMWhKQ8wQIxAOenBxVQXDy15Eed0qPdHAFBA3Zry3HEAdM/6qiu
gEHcxlZDaPb4GtYJpYF/g4n5Ww==
-----END CERTIFICATE-----
`;

export const ecdsaP384KeyPem = `-----BEGIN PRIVATE KEY-----
MIG2AgEAMBAGByqGSM49AgEGBSuBBAAiBIGeMIGbAgEBBDDwZmwePe2VWRsDzwS+
YqjsjnVJmEhmjrKofYbJtv8dISDBx6EYAvp2fF79zjuJ86mhZANiAAQ4CdBG5afv
hSR4M9D55YugfrhJ2oNQxw144EWt4rng4lA4QCNQa+HSnkFWxwyzJmd44SEOBO1L
4rZAtwVpObAgq8rU+cA9Deyvb4BTYGO0grJtzflT6yMiHRMEcRiyFVk=
-----END PRIVATE KEY-----
`;

/** Shared Arrange options for DTLS 1.3 self E2E pairs. */
export type Dtls13PairExtra = {
  certificateRequest?: boolean;
  addressValidation?: "dtls-cookie" | "ice-authenticated" | "none";
  srtpProfiles?: SrtpProfile[];
  maxEarlyAppDataRecords?: number;
  maxEarlyAppDataBytes?: number;
  /** Override the default `[1.3]` (e.g. `[1.2]` for legacy lifecycle tests). */
  protocolVersions?: DtlsVersion[];
  /** Required by the DTLS 1.2 handshake. */
  signatureHash?: Options["signatureHash"];
  /** Server-only override of `protocolVersions` (e.g. dual client → 1.2 server). */
  serverProtocolVersions?: DtlsVersion[];
};

/**
 * Arrange: UDP-linked DtlsServer / DtlsClient for 1.3 self tests.
 * Prefer this over duplicating transport setup across e2e files.
 */
export async function arrangeDtls13Pair(extra?: Dtls13PairExtra) {
  const serverTransport = await UdpTransport.init("udp4");
  const clientTransport = await UdpTransport.init("udp4");
  clientTransport.rinfo = serverTransport.address;
  const { serverProtocolVersions, ...shared } = extra ?? {};
  const base = {
    cert: certPem,
    key: keyPem,
    protocolVersions: [DtlsVersion.V1_3] as const,
    addressValidation: "none" as const,
    ...shared,
  };
  const server = new DtlsServer({
    transport: serverTransport,
    ...base,
    ...(serverProtocolVersions
      ? { protocolVersions: serverProtocolVersions }
      : {}),
  });
  const client = new DtlsClient({ transport: clientTransport, ...base });
  return { server, client, serverTransport, clientTransport };
}

/**
 * Arrange: UDP-linked DtlsServer / DtlsClient for DTLS 1.2 self tests, with
 * the server's default address validation (HelloVerifyRequest cookie) on.
 */
export async function arrangeDtls12Pair() {
  const serverTransport = await UdpTransport.init("udp4");
  const clientTransport = await UdpTransport.init("udp4");
  clientTransport.rinfo = serverTransport.address;
  const base = {
    cert: certPem,
    key: keyPem,
    signatureHash: rsaSignatureHash,
  };
  const server = new DtlsServer({ transport: serverTransport, ...base });
  const client = new DtlsClient({ transport: clientTransport, ...base });
  const close = async () => {
    client.close();
    server.close();
    await Promise.allSettled([
      clientTransport.close(),
      serverTransport.close(),
    ]);
  };
  return { server, client, serverTransport, clientTransport, close };
}

/**
 * Arrange: `openssl s_server -dtls1_2` on an OS-assigned free UDP port.
 *
 * Fixed ports (e.g. 55562) sit inside the Linux ephemeral range, so any
 * unrelated process can already hold them; openssl then fails to bind and
 * the handshake only surfaces as a timeout. Pick the port at runtime, wait
 * for openssl's `ACCEPT` instead of a fixed sleep, and report its stderr if
 * it never starts listening.
 */
export async function spawnOpensslDtls12Server(
  extraArgs: string[] = [],
  {
    attempts = 3,
    certFile = "./assets/cert.pem",
    keyFile = "./assets/key.pem",
  }: { attempts?: number; certFile?: string; keyFile?: string } = {},
) {
  for (let attempt = 1; ; attempt++) {
    const port = await randomPort("udp4");
    const proc = spawn("openssl", [
      "s_server",
      "-cert",
      certFile,
      "-key",
      keyFile,
      "-dtls1_2",
      "-accept",
      `127.0.0.1:${port}`,
      ...extraArgs,
    ]);
    proc.stdout.setEncoding("ascii");
    proc.stderr.setEncoding("ascii");
    let stderr = "";
    proc.stderr.on("data", (data: string) => {
      stderr += data;
    });

    const listening = await new Promise<boolean>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        proc.stdout.off("data", onData);
        proc.off("exit", onExit);
        proc.off("error", onError);
      };
      const onData = (data: string) => {
        if (data.includes("ACCEPT")) {
          cleanup();
          resolve(true);
        }
      };
      const onExit = () => {
        cleanup();
        resolve(false);
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      const timer = setTimeout(onExit, 5_000);
      proc.stdout.on("data", onData);
      proc.once("exit", onExit);
      proc.once("error", onError);
    });

    if (listening) {
      return {
        port,
        stdout: proc.stdout,
        /** Lines written here are sent to the connected client. */
        stdin: proc.stdin,
        close: () => {
          proc.kill("SIGTERM");
        },
      };
    }
    proc.kill("SIGTERM");
    if (attempt >= attempts) {
      throw new Error(
        `openssl s_server did not start on 127.0.0.1:${port}: ${stderr.trim()}`,
      );
    }
  }
}

/** `openssl s_client -dtls1_2` to `127.0.0.1:port`; `close()` stops it by PID. */
export function spawnOpensslDtls12Client(
  port: number,
  extraArgs: string[] = [],
) {
  const proc = spawn("openssl", [
    "s_client",
    "-dtls1_2",
    "-connect",
    `127.0.0.1:${port}`,
    ...extraArgs,
  ]);
  proc.stdout.setEncoding("ascii");
  return {
    stdout: proc.stdout,
    /** Lines written here are sent to the server. */
    stdin: proc.stdin,
    close: () => {
      proc.kill("SIGTERM");
    },
  };
}

/**
 * Write PEM certificate / key files for an `openssl` command line (`-cert`,
 * `-key`); `cleanup()` removes them.
 */
export function writeOpensslPemFiles(cert: string, key: string) {
  const dir = mkdtempSync(join(tmpdir(), "werift-dtls-pem-"));
  const certFile = join(dir, "cert.pem");
  const keyFile = join(dir, "key.pem");
  writeFileSync(certFile, cert);
  writeFileSync(keyFile, key);
  return {
    certFile,
    keyFile,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * Accumulate an `openssl` process's stdout; `waitFor` resolves with the whole
 * output once it matches `pattern`.
 */
export function collectOpensslOutput(stdout: NodeJS.ReadableStream) {
  let text = "";
  stdout.on("data", (data: string) => {
    text += data;
  });
  return {
    text: () => text,
    waitFor: (pattern: RegExp | string, timeoutMs = 10_000) =>
      new Promise<string>((resolve, reject) => {
        const matches = () =>
          typeof pattern === "string"
            ? text.includes(pattern)
            : pattern.test(text);
        if (matches()) return resolve(text);
        const timer = setTimeout(() => {
          stdout.off("data", onData);
          reject(
            new Error(
              `openssl output has no ${pattern} within ${timeoutMs} ms`,
            ),
          );
        }, timeoutMs);
        const onData = () => {
          if (!matches()) return;
          clearTimeout(timer);
          stdout.off("data", onData);
          resolve(text);
        };
        stdout.on("data", onData);
      }),
  };
}

/**
 * Arrange: a plain DTLS 1.3 engine pair (Dtls13Connection) over loopback UDP,
 * for tests that patch engine internals (e.g. the server's ACK send).
 */
export async function arrangeDtls13EnginePair({
  certificateRequest = false,
}: {
  certificateRequest?: boolean;
} = {}) {
  const serverTransport = await UdpTransport.init("udp4");
  const clientTransport = await UdpTransport.init("udp4");
  clientTransport.rinfo = serverTransport.address;
  const base = {
    cert: certPem,
    key: keyPem,
    addressValidation: "none" as const,
    offeredProtocolVersions: [DtlsVersion.V1_3],
  };
  const server = new Dtls13Connection(
    { ...base, transport: serverTransport, certificateRequest },
    SessionType.SERVER,
  );
  const client = new Dtls13Connection(
    { ...base, transport: clientTransport },
    SessionType.CLIENT,
  );
  return {
    server,
    client,
    serverTransport,
    clientTransport,
    close: async () => {
      client.close();
      server.close();
      await Promise.allSettled([
        serverTransport.close(),
        clientTransport.close(),
      ]);
    },
  };
}

/**
 * Arrange: DTLS 1.3 engine pair where the server has epoch-3 write keys and
 * the client has epoch-3 read keys but its markConnected() is held, so server
 * application data lands in the client's pre-connect early buffer.
 * `release()` lets the client finish the handshake.
 */
export async function arrangeHeldEarlyServerAppData(
  clientLimits: {
    maxEarlyAppDataRecords?: number;
    maxEarlyAppDataBytes?: number;
  } = {},
) {
  const serverTransport = await UdpTransport.init("udp4");
  const clientTransport = await UdpTransport.init("udp4");
  clientTransport.rinfo = serverTransport.address;
  const base = {
    cert: certPem,
    key: keyPem,
    addressValidation: "none" as const,
    offeredProtocolVersions: [DtlsVersion.V1_3],
  };
  const server = new Dtls13Connection(
    { ...base, transport: serverTransport },
    SessionType.SERVER,
  );
  const client = new Dtls13Connection(
    { ...base, transport: clientTransport, ...clientLimits },
    SessionType.CLIENT,
  );

  // epoch-3 鍵は入れつつ markConnected だけ遅らせ、早期バッファを観測する
  const originalMarkConnected = client["markConnected"].bind(client);
  let heldOpts: Parameters<Dtls13Connection["markConnected"]> | undefined;
  client["markConnected"] = (opts) => {
    heldOpts = [opts];
  };
  const received: string[] = [];
  client.onData.subscribe((data) => {
    received.push(data.toString());
  });
  const errors: Error[] = [];
  client.onError.subscribe((e) => errors.push(e));
  server.onError.subscribe((e) => errors.push(e));

  void client.connect();
  for (let i = 0; i < 100; i++) {
    if (client["epochs"].get(3)?.readKeys && !client.connected) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  for (let i = 0; i < 50; i++) {
    if (server["writeEpoch"] >= 3) break;
    await new Promise((r) => setTimeout(r, 10));
  }

  return {
    server,
    client,
    received,
    errors,
    /** Resume the held markConnected() and wait for the client onConnect. */
    release: async () => {
      const connected = new Promise<void>((resolve) => {
        client.onConnect.subscribe(() => resolve());
      });
      client["markConnected"] = originalMarkConnected;
      originalMarkConnected(...(heldOpts ?? []));
      await connected;
    },
    close: () => {
      client.close();
      server.close();
    },
  };
}

/**
 * Shared Arrange: a transport that sends nowhere and records every datagram
 * (a peer that never answers the handshake).
 */
export function createSilentTransport() {
  const sent: Buffer[] = [];
  const transport: Transport = {
    type: "silent",
    address: {} as Transport["address"],
    closed: false,
    onData: () => {},
    send: async (data) => {
      sent.push(data);
    },
    close: async () => {
      transport.closed = true;
    },
  };
  return { transport, sent };
}

/**
 * Arrange: a DTLS 1.3 self pair stopped part-way through the handshake.
 * - `server-before-peer-finished`: the server is write-ready but holds the
 *   client's Finished (peer not authenticated, handshake not complete).
 * - `client-before-final-ack`: the client is connected (peer authenticated)
 *   but the server never ACKs the client's final flight.
 * `release()` lets a held handshake continue so the pair can shut down.
 */
export async function arrangePartialDtls13Handshake(
  stop: "server-before-peer-finished" | "client-before-final-ack",
) {
  const pair = await arrangeDtls13Pair({
    signatureHash: {
      hash: HashAlgorithm.sha256_4,
      signature: SignatureAlgorithm.rsa_1,
    },
  });
  const { server, client } = pair;
  let release = () => {};
  const engine = (
    server as unknown as {
      engine13: {
        onClientFinished: () => Promise<void>;
        sendAck: () => Promise<number>;
      };
    }
  ).engine13;
  if (stop === "server-before-peer-finished") {
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    engine.onClientFinished = async () => {
      await held;
    };
    await client.connect();
    await server.waitForWriteReady();
  } else {
    engine.sendAck = async () => 0;
    const connected = client.onConnect.asPromise();
    await client.connect();
    await connected;
  }
  const stopped = stop === "server-before-peer-finished" ? server : client;
  return { ...pair, stopped, release: () => release() };
}

/** signatureHash matching the RSA fixture certificate ({@link certPem} / {@link keyPem}). */
export const rsaSignatureHash = {
  hash: HashAlgorithm.sha256_4,
  signature: SignatureAlgorithm.rsa_1,
};

/** DTLS 1.2 association address pinning is opt-in: pass this to enable it. */
export const dtls12AddressPin = {
  peerIdentityMode: "datagram-address",
} as const satisfies Partial<Options>;

export type UdpDtlsPairOptions = {
  /** Options given to both server and client (after cert / key / signatureHash). */
  shared?: Partial<Options>;
  /** Server-only options, applied after {@link shared}. */
  server?: Partial<Options>;
  /** Client-only options, applied after {@link shared}. */
  client?: Partial<Options>;
  /** Fail the connect wait on the first onError of either side (default true). */
  rejectOnError?: boolean;
  /** Called after the sockets exist and before the client connects (e.g. to wrap transport sends). */
  beforeConnect?: (pair: {
    server: DtlsServer;
    client: DtlsClient;
    serverTransport: UdpTransport;
    clientTransport: UdpTransport;
  }) => void;
};

/**
 * Shared Arrange: UDP-linked DtlsServer / DtlsClient with the RSA fixture
 * certificate, connected (both onConnect fired) within 15 s.
 */
export async function connectUdpDtlsPair({
  shared,
  server: serverOptions,
  client: clientOptions,
  rejectOnError = true,
  beforeConnect,
}: UdpDtlsPairOptions = {}) {
  const serverTransport = await UdpTransport.init("udp4");
  const clientTransport = await UdpTransport.init("udp4");
  clientTransport.rinfo = serverTransport.address;

  const base = {
    cert: certPem,
    key: keyPem,
    signatureHash: rsaSignatureHash,
    ...shared,
  };
  const server = new DtlsServer({
    transport: serverTransport,
    ...base,
    ...serverOptions,
  });
  const client = new DtlsClient({
    transport: clientTransport,
    ...base,
    ...clientOptions,
  });
  beforeConnect?.({ server, client, serverTransport, clientTransport });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("connect timeout")),
      15_000,
    );
    let c = false;
    let s = false;
    const done = () => {
      if (c && s) {
        clearTimeout(timer);
        resolve();
      }
    };
    client.onConnect.subscribe(() => {
      c = true;
      done();
    });
    server.onConnect.subscribe(() => {
      s = true;
      done();
    });
    if (rejectOnError) {
      client.onError.subscribe((e) => {
        clearTimeout(timer);
        reject(e);
      });
      server.onError.subscribe((e) => {
        clearTimeout(timer);
        reject(e);
      });
    }
    void client.connect();
  });

  return { client, server, clientTransport, serverTransport };
}

/**
 * Remote address [host, port] of a UDP transport as its peer sees it
 * (a wildcard bind is reached through 127.0.0.1).
 */
export function peerOf(t: {
  address: { address: string; port: number } | string;
}): [string, number] {
  const a = t.address as { address: string; port: number };
  return [a.address === "0.0.0.0" ? "127.0.0.1" : a.address, a.port];
}

/**
 * Addressless but peer-authenticated transport (ICE-like): no rinfo, and
 * onData carries no source address unless {@link fakeRxAddr} is set.
 */
export class PeerAuthTransport implements Transport {
  type = "ice";
  closed = false;
  readonly peerAuthenticated = true;
  /** When set, onData is invoked with this fake source (wrong-addr RX). */
  fakeRxAddr?: Address;
  onData: (data: Buffer, addr: Address) => void = () => {};
  private peer?: PeerAuthTransport;

  private readonly udp: UdpTransport;

  constructor(udp: UdpTransport) {
    this.udp = udp;
    udp.onData = (data) => {
      // Default: no source address — same as WebRTC IceTransport
      this.onData(data, this.fakeRxAddr as any);
    };
  }

  get address() {
    return this.udp.address as any;
  }

  link(peer: PeerAuthTransport) {
    this.peer = peer;
  }

  send = async (data: Buffer, _addr?: Address) => {
    if (this.closed || !this.peer) return;
    // Deliver to peer's UDP stack so rinfo is not required
    const p = this.peer;
    queueMicrotask(() => {
      if (!p.closed) p.onData(data, p.fakeRxAddr as any);
    });
  };

  close = async () => {
    this.closed = true;
    await this.udp.close().catch(() => {});
  };
}

/** Shared Arrange: two {@link PeerAuthTransport}s linked to each other. */
export async function linkedPeerAuthTransports() {
  const u1 = await UdpTransport.init("udp4");
  const u2 = await UdpTransport.init("udp4");
  const t1 = new PeerAuthTransport(u1);
  const t2 = new PeerAuthTransport(u2);
  t1.link(t2);
  t2.link(t1);
  return { t1, t2 };
}

/**
 * Shared Arrange: server (t1) / client (t2) over {@link linkedPeerAuthTransports},
 * both with the RSA fixture cert / key plus `options`; resolves once the client
 * is connected (20 s timeout), rejects on either side's onError.
 */
export async function connectPeerAuthPair(options: Partial<Options>) {
  const { t1, t2 } = await linkedPeerAuthTransports();

  const base = { cert: certPem, key: keyPem, ...options };
  const server = new DtlsServer({ transport: t1, ...base });
  const client = new DtlsClient({ transport: t2, ...base });

  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("connect timeout")), 20_000);
    client.onConnect.subscribe(() => {
      clearTimeout(t);
      resolve();
    });
    client.onError.subscribe((e) => {
      clearTimeout(t);
      reject(e);
    });
    server.onError.subscribe((e) => {
      clearTimeout(t);
      reject(e);
    });
    void client.connect();
  });

  return { client, server, t1, t2 };
}

export type ClientRandom = { gmt_unix_time: number; random_bytes: Buffer };

/** A fresh ClientHello random, captured so CH1 / CH2 can reuse it. */
export function fixedClientRandom(): ClientRandom {
  const r = new DtlsRandom();
  return {
    gmt_unix_time: r.gmt_unix_time,
    random_bytes: Buffer.from(r.random_bytes),
  };
}

/**
 * DTLS 1.2 ClientHello (legacy_version 0xfefd) for the RSA fixture server:
 * secp256r1 / x25519 curves, rsa_pkcs1_sha256, ECDHE_RSA_AES_128_GCM.
 */
export function build12ClientHello(opts?: {
  cookie?: Buffer;
  random?: ClientRandom;
  /** Explicit cipher suites (overrides {@link only13Cipher} / {@link ecdsaOnly}). */
  ciphers?: number[];
  /** Offer only TLS_AES_128_GCM_SHA256 (0x1301). */
  only13Cipher?: boolean;
  /** ECDSA-only signature / suite, so an RSA server fails cipher negotiation. */
  ecdsaOnly?: boolean;
  /** Named curves (default secp256r1, x25519). */
  curves?: number[];
  /** Signature algorithm offered with SHA-256 (default rsa_1, or ecdsa_3 with {@link ecdsaOnly}). */
  signature?: number;
  /** Append a use_srtp extension with these profiles. */
  srtpProfiles?: number[];
  /** Append the extended_master_secret extension. */
  ems?: boolean;
  /** Wire versions for supported_versions (RFC 8446). Absent = legacy 1.2. */
  supportedVersions?: number[];
}): ClientHello {
  const curves = new EllipticCurves({
    data: opts?.curves ?? [23, 29], // secp256r1, x25519
  });
  const signature = new Signature({
    data: [
      {
        hash: HashAlgorithm.sha256_4,
        signature: (opts?.signature ??
          (opts?.ecdsaOnly
            ? SignatureAlgorithm.ecdsa_3
            : SignatureAlgorithm.rsa_1)) as SignatureHash["signature"],
      },
    ],
  });
  const extensions = [curves.extension, signature.extension];
  if (opts?.supportedVersions?.length) {
    extensions.unshift(
      SupportedVersions.forClient(opts.supportedVersions).clientExtension,
    );
  }
  if (opts?.ems) {
    extensions.push({ type: ExtendedMasterSecret.type, data: Buffer.alloc(0) });
  }
  if (opts?.srtpProfiles) {
    extensions.push(UseSRTP.create(opts.srtpProfiles).extension);
  }
  const defaultCiphers = opts?.only13Cipher
    ? [0x1301]
    : opts?.ecdsaOnly
      ? [CipherSuite.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256_49195]
      : [CipherSuite.TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256_49199];
  return new ClientHello(
    { major: 254, minor: 253 },
    opts?.random ?? fixedClientRandom(),
    Buffer.alloc(0),
    opts?.cookie ?? Buffer.alloc(0),
    opts?.ciphers ?? defaultCiphers,
    [0],
    extensions,
  );
}

/** A ClientHello as the reassembler hands it to `handleHandshakes`. */
export function chAsAssembled(hello: ClientHello): FragmentedHandshake[] {
  return [FragmentedHandshake.assemble([hello.toFragment()])];
}

/**
 * DTLS 1.3 ClientHello as an epoch-0 plaintext record (message_seq 0):
 * supported_versions [DTLS 1.3], one group with a key_share, default
 * signature_algorithms. Each option replaces one field to make it invalid.
 */
export function build13ClientHelloRecord(opts?: {
  legacyVersion?: { major: number; minor: number };
  legacyCookie?: Buffer;
  cipherSuites?: number[];
  compression?: number[];
  /** key_share public key (default: a fresh key pair of {@link group}). */
  keyExchange?: Buffer;
  group?: number;
}): Buffer {
  const group = opts?.group ?? NamedCurveAlgorithm.x25519_29;
  const kp =
    opts?.keyExchange != null
      ? { publicKey: opts.keyExchange }
      : generateKeyPair(group as any);
  const curves = EllipticCurves.createEmpty();
  curves.data = [group] as any;
  const ch = new ClientHello(
    opts?.legacyVersion ?? WireVersion.DTLS_1_2,
    new DtlsRandom(),
    Buffer.alloc(0),
    opts?.legacyCookie ?? Buffer.alloc(0),
    opts?.cipherSuites ?? [CipherSuite.TLS_AES_128_GCM_SHA256_0x1301],
    opts?.compression ?? [0],
    [
      SupportedVersions.forClient([DTLS_1_3_VERSION]).clientExtension,
      curves.extension,
      KeyShare.forClient([{ group, keyExchange: kp.publicKey as Buffer }])
        .clientExtension,
      SignatureAlgorithms.create().extension,
    ],
  );
  ch.messageSeq = 0;
  const frag = ch.toFragment();
  frag.message_seq = 0;
  return serializePlaintextRecord(
    ContentType.handshake,
    0,
    0,
    frag.serialize(),
  );
}

/**
 * HelloVerifyRequest cookie in an epoch-0 handshake datagram, or `undefined`
 * when the datagram is not an unfragmented HelloVerifyRequest. Reads the wire
 * (record header 13 bytes + handshake header 12 bytes) the way a DTLS 1.2
 * client sees it.
 */
export function helloVerifyRequestCookieOf(
  datagram: Buffer,
): Buffer | undefined {
  const RECORD_HEADER = 13;
  const HANDSHAKE_HEADER = 12;
  if (datagram.length < RECORD_HEADER + HANDSHAKE_HEADER) return undefined;
  if (datagram[0] !== ContentType.handshake) return undefined;
  if (datagram[RECORD_HEADER] !== HandshakeType.hello_verify_request_3) {
    return undefined;
  }
  const bodyLength = datagram.readUIntBE(RECORD_HEADER + 9, 3);
  const body = datagram.subarray(
    RECORD_HEADER + HANDSHAKE_HEADER,
    RECORD_HEADER + HANDSHAKE_HEADER + bodyLength,
  );
  return Buffer.from(ServerHelloVerifyRequest.deSerialize(body).cookie);
}
