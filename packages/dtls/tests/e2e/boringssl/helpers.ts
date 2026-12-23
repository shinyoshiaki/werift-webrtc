import { type ChildProcessWithoutNullStreams, spawn } from "child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { type Address, UdpTransport } from "../../../../common/src";
import {
  type Dtls13NamedGroups,
  DtlsClient,
  type DtlsSocket,
  DtlsVersion,
} from "../../../src";
import {
  createDtlsClientInternal,
  createDtlsServerInternal,
  type DtlsInternalOptions,
} from "../../../src/internal";
import { certPem, keyPem } from "../../fixture";

/** Pinned BoringSSL revision (BORINGSSL_REVISION file is source of truth). */
export const BORINGSSL_PIN_REVISION = (() => {
  try {
    const candidates = [
      join(__dirname, "../../../tools/boringssl-dtls13/BORINGSSL_REVISION"),
      join(__dirname, "BORINGSSL_REVISION"),
    ];
    for (const p of candidates) {
      if (existsSync(p)) {
        return readFileSync(p, "utf8").trim();
      }
    }
  } catch {
    /* fall through */
  }
  return "a204be272595867e7069221050f19697a0cf66ad";
})();

/** Path written by fetch-and-build-boringssl.sh after a successful pin build. */
export function readBuiltRevision(): string | undefined {
  const p = join(__dirname, ".built-revision");
  if (!existsSync(p)) return undefined;
  return readFileSync(p, "utf8").trim();
}

export function resolveBsslPath(): string | undefined {
  if (process.env.WERIFT_BORINGSSL_BSSL) {
    return process.env.WERIFT_BORINGSSL_BSSL;
  }
  const candidates = [
    join(process.cwd(), "third_party/boringssl/build/tool/bssl"),
    join(process.cwd(), "../../third_party/boringssl/build/tool/bssl"),
    "/usr/local/bin/bssl",
  ];
  return candidates.find((p) => existsSync(p));
}

export function requireBsslOrSkip(): string {
  const path = resolveBsslPath();
  if (!path) {
    // Local skip with reason; required CI must set WERIFT_BORINGSSL_BSSL
    return "";
  }
  return path;
}

export function spawnBssl(
  args: string[],
  bsslPath: string,
): ChildProcessWithoutNullStreams {
  const child = spawn(bsslPath, args, {
    stdio: ["pipe", "pipe", "pipe"],
  });
  return child;
}

export async function waitForExit(
  child: ChildProcessWithoutNullStreams,
  timeoutMs: number,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => {
    stdout += d.toString();
  });
  child.stderr.on("data", (d) => {
    stderr += d.toString();
  });
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      child.kill("SIGKILL");
      reject(
        new Error(
          `bssl timeout after ${timeoutMs}ms\nstdout=${stdout}\nstderr=${stderr}`,
        ),
      );
    }, timeoutMs);
    child.on("exit", (code) => {
      clearTimeout(t);
      resolve({ code, stdout, stderr });
    });
  });
}

/** Persist flight/alert diagnostics for failed interop runs (CI artifacts). */
const INTEROP_LOG_DIR = join(tmpdir(), `werift-bssl-logs-${process.pid}`);
export function interopLog(name: string, body: string) {
  try {
    mkdirSync(INTEROP_LOG_DIR, { recursive: true });
    const path = join(INTEROP_LOG_DIR, `${name}.log`);
    appendFileSync(path, body + "\n");
    console.info(`[boringssl] log written: ${path}`);
  } catch (e) {
    console.error("[boringssl] failed to write log", e);
  }
}

/**
 * Native harness path (preferred). Built via ./build-bssl-echo.sh / fetch-and-build-boringssl.sh.
 * Override: WERIFT_BORINGSSL_DTLS_ECHO
 */
export function resolveEchoPath(): string | undefined {
  if (process.env.WERIFT_BORINGSSL_DTLS_ECHO) {
    return process.env.WERIFT_BORINGSSL_DTLS_ECHO;
  }
  const local = join(__dirname, "dtls13_echo");
  if (existsSync(local)) return local;
  return undefined;
}

/**
 * Options of `dtls13_echo` (see tools/boringssl-dtls13/native/dtls13_echo.c).
 * Omitted fields keep the harness default: groups "X25519", expected group X25519.
 */
export interface EchoOptions {
  /** `--groups`: SSL_CTX_set1_groups_list, e.g. "X25519MLKEM768:X25519". */
  groups?: string;
  /** `--expect-group`: name / number SSL_get_group_id must match, or "any". */
  expectGroup?: string;
  /** `--key-shares` (client): groups of the initial key_share. */
  keyShares?: string;
  /** `--server-preference` (server): pick the group by the server's order. */
  serverPreference?: boolean;
  /** `--ml-dsa-44`: mutual authentication, only mldsa44 accepted. */
  mlDsa44?: boolean;
}

function echoOptionArgs(o: EchoOptions = {}): string[] {
  return [
    ...(o.groups ? ["--groups", o.groups] : []),
    ...(o.expectGroup ? ["--expect-group", o.expectGroup] : []),
    ...(o.keyShares ? ["--key-shares", o.keyShares] : []),
    ...(o.serverPreference ? ["--server-preference"] : []),
    ...(o.mlDsa44 ? ["--ml-dsa-44"] : []),
  ];
}

export function spawnEcho(args: string[]): ChildProcessWithoutNullStreams {
  const echoPath = resolveEchoPath();
  if (!echoPath) {
    throw new Error(
      "dtls13_echo missing; run fetch-and-build-boringssl.sh or set WERIFT_BORINGSSL_DTLS_ECHO",
    );
  }
  return spawn(echoPath, args, { stdio: ["pipe", "pipe", "pipe"] });
}

/** Certificate and key (PEM) of one side; default: the RSA fixture. */
export interface PeerCertificate {
  certPem: string;
  keyPem: string;
}

export function writeCerts(certificate?: PeerCertificate) {
  const dir = join(tmpdir(), `werift-bssl-${process.pid}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const certPath = join(dir, "cert.pem");
  const keyPath = join(dir, "key.pem");
  writeFileSync(certPath, certificate?.certPem ?? certPem);
  writeFileSync(keyPath, certificate?.keyPem ?? keyPem);
  return { dir, certPath, keyPath };
}

/**
 * Wire impairment on werift's UDP socket: each function turns the n-th
 * datagram (0-based, per direction) into the datagrams actually sent /
 * delivered (none = loss, two = duplication). `mtu` is werift's DTLS mtu.
 */
export interface WireImpairment {
  /** werift → BoringSSL. */
  outbound?: (data: Buffer, index: number) => Buffer[];
  /** BoringSSL → werift. */
  inbound?: (data: Buffer, index: number) => Buffer[];
  mtu?: number;
  /**
   * Datagrams delivered to werift (as if from BoringSSL) when BoringSSL's
   * first datagram arrives; BoringSSL's own datagrams are then held for
   * `holdInboundMs` (e.g. a forged HelloVerifyRequest that wins the race).
   */
  inboundFirst?: Buffer[];
  holdInboundMs?: number;
}

/** Datagram counts after {@link impairUdpTransport} (what crossed the wire). */
export interface WireCounts {
  outboundDropped: number;
  inboundDropped: number;
  inboundDuplicated: number;
}

/** Arrange: apply a {@link WireImpairment} to werift's UdpTransport (test-only patch). */
function impairUdpTransport(
  transport: UdpTransport,
  impairment: WireImpairment | undefined,
): WireCounts {
  const counts = {
    outboundDropped: 0,
    inboundDropped: 0,
    inboundDuplicated: 0,
  };
  if (!impairment) return counts;
  const { outbound, inboundFirst, holdInboundMs = 0 } = impairment;
  let inbound = impairment.inbound;
  let setDeliver: ((fn: (data: Buffer) => void) => void) | undefined;
  if (inboundFirst) {
    // 最初の受信時に inboundFirst を先に渡し、BoringSSL の datagram は holdInboundMs 遅らせる
    const base = inbound ?? ((data: Buffer) => [data]);
    let held: Buffer[] | undefined;
    let deliver: ((data: Buffer) => void) | undefined;
    inbound = (data, index) => {
      if (held) {
        held.push(...base(data, index));
        return [];
      }
      if (index > 0) return base(data, index);
      held = [...base(data, index)];
      setTimeout(() => {
        const batch = held ?? [];
        held = undefined;
        for (const d of batch) deliver?.(d);
      }, holdInboundMs);
      return inboundFirst;
    };
    setDeliver = (fn) => {
      deliver = fn;
    };
  }
  if (outbound) {
    const send = transport.send;
    let index = 0;
    transport.send = async (data, addr, options) => {
      const out = outbound(data, index++);
      if (out.length === 0) counts.outboundDropped++;
      for (const d of out) await send(d, addr, options);
    };
  }
  if (inbound) {
    const impairIn = inbound;
    let handler = transport.onData;
    let index = 0;
    let lastAddr: Address | undefined;
    setDeliver?.((d) => {
      if (lastAddr) handler(d, lastAddr);
    });
    Object.defineProperty(transport, "onData", {
      configurable: true,
      get: () => (data: Buffer, addr: Address) => {
        lastAddr = addr;
        const delivered = impairIn(data, index++);
        if (delivered.length === 0) counts.inboundDropped++;
        if (delivered.length > 1) counts.inboundDuplicated++;
        for (const d of delivered) handler(d, addr);
      },
      set: (next: typeof handler) => {
        handler = next;
      },
    });
  }
  return counts;
}

/** What the harness reported from SSL_get_current_cipher / SSL_get_group_id. */
export interface BsslNegotiated {
  cipher: string;
  groupName: string;
  /** SSL_get_group_id (e.g. 0x11ec for X25519MLKEM768, 29 for X25519). */
  groupId: number;
  /** SSL_used_hello_retry_request. */
  hrr: boolean;
  /** SSL_get_peer_signature_algorithm (0 without a peer certificate). */
  peerSignatureAlgorithm: number;
}

/** Parses the `bssl-echo: negotiated ...` line of the harness stderr. */
export function parseBsslNegotiated(
  stderr: string,
): BsslNegotiated | undefined {
  const m =
    /negotiated cipher=(\S+) group=(\S+) group_id=0x([0-9a-f]+) hrr=([01]) peer_sigalg=0x([0-9a-f]+)/.exec(
      stderr,
    );
  if (!m) return undefined;
  return {
    cipher: m[1],
    groupName: m[2],
    groupId: Number.parseInt(m[3], 16),
    hrr: m[4] === "1",
    peerSignatureAlgorithm: Number.parseInt(m[5], 16),
  };
}

/**
 * Child stderr can arrive after the UDP echo; poll for the negotiated line
 * rather than racing the pipe.
 */
async function waitForBsslNegotiated(
  stderr: () => string,
  timeoutMs: number,
): Promise<BsslNegotiated> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const parsed = parseBsslNegotiated(stderr());
    if (parsed) return parsed;
    if (Date.now() > deadline) {
      throw new Error(
        `missing negotiated cipher/group in bssl stderr=${stderr()}`,
      );
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

const signatureSchemeOf = ({ peerAuthentication }: DtlsSocket) =>
  peerAuthentication?.type === "certificate"
    ? peerAuthentication.signatureScheme
    : undefined;

/** Result of one werift × BoringSSL handshake + echo round trip. */
export interface InteropResult {
  /** werift `negotiatedGroup` getter after the handshake. */
  weriftGroup: number | undefined;
  /** CertificateVerify scheme werift verified (werift `peerAuthentication`). */
  weriftPeerSignatureScheme: number | undefined;
  /** Harness report (SSL_get_group_id etc.). */
  bssl: BsslNegotiated;
  /** Application data the werift side received. */
  received: string;
  stderr: string;
  stdout: string;
  /** Datagrams the wire impairment dropped / duplicated. */
  wire: WireCounts;
}

/**
 * werift DtlsClient (DTLS 1.3 only) against a `dtls13_echo server`: handshake,
 * send "hello-bssl", wait for the echo and the harness negotiated line.
 */
export async function weriftClientToBsslServer(params: {
  logName: string;
  /** Certificate of BoringSSL (default: the RSA fixture). */
  bsslCertificate?: PeerCertificate;
  /** Experimental options of werift, e.g. an ML-DSA certificate. */
  weriftOptions?: Partial<DtlsInternalOptions>;
  namedGroups?: readonly Dtls13NamedGroups[];
  /** werift `keyShareGroups` (groups of the first ClientHello key_share). */
  keyShareGroups?: readonly Dtls13NamedGroups[];
  echo?: EchoOptions;
  impairment?: WireImpairment;
  /** werift `protocolVersions` (default DTLS 1.3 only). */
  protocolVersions?: DtlsVersion[];
}): Promise<InteropResult> {
  const { certPath, keyPath } = writeCerts(params.bsslCertificate);
  const port = 45000 + Math.floor(Math.random() * 1000);

  const serverProc = spawnEcho([
    ...echoOptionArgs(params.echo),
    "server",
    String(port),
    certPath,
    keyPath,
  ]);
  let stderr = "";
  let stdout = "";
  serverProc.stderr.on("data", (d) => {
    stderr += d.toString();
  });
  serverProc.stdout.on("data", (d) => {
    stdout += d.toString();
  });

  await new Promise((r) => setTimeout(r, 200));

  const transport = await UdpTransport.init("udp4");
  transport.rinfo = { address: "127.0.0.1", port };
  const wire = impairUdpTransport(transport, params.impairment);

  const client = createDtlsClientInternal({
    transport,
    cert: certPem,
    key: keyPem,
    protocolVersions: params.protocolVersions ?? [DtlsVersion.V1_3],
    addressValidation: "none",
    ...(params.namedGroups ? { namedGroups: params.namedGroups } : {}),
    ...(params.keyShareGroups ? { keyShareGroups: params.keyShareGroups } : {}),
    ...(params.impairment?.mtu ? { mtu: params.impairment.mtu } : {}),
    ...params.weriftOptions,
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const fail = (tag: string, msg: string) => {
        clearTimeout(timer);
        interopLog(`${params.logName}-${tag}`, msg);
        reject(new Error(msg));
      };
      const timer = setTimeout(
        () =>
          fail("timeout", `BoringSSL server interop timeout\nstderr=${stderr}`),
        15_000,
      );
      client.onConnect.subscribe(() => {
        clearTimeout(timer);
        resolve();
      });
      client.onError.subscribe((e) => {
        fail("error", `${e.message}\nstderr=${stderr}`);
      });
      serverProc.on("exit", (code) => {
        if (code !== 0 && code !== null) {
          fail("exit", `bssl server exit ${code}\nstderr=${stderr}`);
        }
      });
      client.connect().catch((e) => {
        fail("connect", `${String(e)}\nstderr=${stderr}`);
      });
    });
    const weriftGroup = client.negotiatedGroup;
    const weriftPeerSignatureScheme = signatureSchemeOf(client);

    // DTLS does not retransmit application data: resend until the echo
    // arrives (as SCTP would), since a lossy wire or a server that has not
    // yet received the client Finished can drop the first copy.
    let resend: ReturnType<typeof setInterval> | undefined;
    const received = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        clearInterval(resend);
        const msg = `data exchange timeout\nstderr=${stderr}`;
        interopLog(`${params.logName}-data`, msg);
        reject(new Error(msg));
      }, 10_000);
      client.onData.subscribe((data) => {
        clearTimeout(timer);
        clearInterval(resend);
        resolve(data.toString());
      });
      void client.send(Buffer.from("hello-bssl"));
      resend = setInterval(
        () => void client.send(Buffer.from("hello-bssl")),
        500,
      );
    });
    const bssl = await waitForBsslNegotiated(() => stderr, 2_000);
    interopLog(
      `${params.logName}-ok`,
      `handshake+bidirectional data ok weriftGroup=${weriftGroup}\nstderr=${stderr}`,
    );
    return {
      weriftGroup,
      weriftPeerSignatureScheme,
      bssl,
      received,
      stderr,
      stdout,
      wire,
    };
  } finally {
    client.close();
    serverProc.kill("SIGTERM");
  }
}

/**
 * `dtls13_echo client` against a werift DtlsServer (DTLS 1.3 only): the server
 * echoes the client's "hello-from-bssl", which the harness prints to stdout.
 */
export async function bsslClientToWeriftServer(params: {
  logName: string;
  /** Certificate of BoringSSL (default: the RSA fixture). */
  bsslCertificate?: PeerCertificate;
  /** Experimental options of werift, e.g. an ML-DSA certificate. */
  weriftOptions?: Partial<DtlsInternalOptions>;
  namedGroups?: readonly Dtls13NamedGroups[];
  echo?: EchoOptions;
  impairment?: WireImpairment;
}): Promise<InteropResult> {
  const { certPath, keyPath } = writeCerts(params.bsslCertificate);
  const serverTransport = await UdpTransport.init("udp4");
  const port = serverTransport.address.port;
  const wire = impairUdpTransport(serverTransport, params.impairment);

  const server = createDtlsServerInternal({
    transport: serverTransport,
    cert: certPem,
    key: keyPem,
    protocolVersions: [DtlsVersion.V1_3],
    addressValidation: "none",
    ...(params.namedGroups ? { namedGroups: params.namedGroups } : {}),
    ...(params.impairment?.mtu ? { mtu: params.impairment.mtu } : {}),
    ...params.weriftOptions,
  });

  let received = "";
  const dataPromise = new Promise<void>((resolve) => {
    server.onData.subscribe((d) => {
      received = d.toString();
      void server.send(d); // echo
      resolve();
    });
  });

  const clientProc = spawnEcho([
    ...echoOptionArgs(params.echo),
    "client",
    "127.0.0.1",
    String(port),
    certPath,
    keyPath,
  ]);
  let stderr = "";
  let stdout = "";
  clientProc.stderr.on("data", (d) => {
    stderr += d.toString();
  });
  clientProc.stdout.on("data", (d) => {
    stdout += d.toString();
  });
  const fail = (tag: string, msg: string) => {
    interopLog(`${params.logName}-${tag}`, msg);
    return new Error(msg);
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          fail(
            "timeout",
            `BoringSSL client interop timeout\nstderr=${stderr}\nstdout=${stdout}`,
          ),
        );
      }, 15_000);
      server.onConnect.subscribe(() => {
        clearTimeout(timer);
        resolve();
      });
      server.onError.subscribe((e) => {
        clearTimeout(timer);
        reject(
          fail("error", `${e.message}\nstderr=${stderr}\nstdout=${stdout}`),
        );
      });
      clientProc.on("exit", (code) => {
        if (code !== 0 && code !== null) {
          clearTimeout(timer);
          reject(
            fail(
              "exit",
              `bssl client exit ${code}\nstderr=${stderr}\nstdout=${stdout}`,
            ),
          );
        }
      });
    });
    const weriftGroup = server.negotiatedGroup;
    const weriftPeerSignatureScheme = signatureSchemeOf(server);

    await Promise.race([
      dataPromise,
      new Promise<void>((_, reject) =>
        setTimeout(
          () =>
            reject(
              fail(
                "no-data",
                `server did not receive client app data\nstderr=${stderr}\nstdout=${stdout}`,
              ),
            ),
          5_000,
        ),
      ),
    ]);

    // The client prints the echo response to stdout.
    const deadline = Date.now() + 5_000;
    while (!stdout.includes("hello-from-bssl")) {
      if (Date.now() > deadline) {
        throw fail(
          "no-echo",
          `client did not print echo response\nstdout=${stdout}\nstderr=${stderr}`,
        );
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    const bssl = await waitForBsslNegotiated(() => stderr, 2_000);
    interopLog(
      `${params.logName}-ok`,
      `handshake+bidirectional data ok gotData=${received} weriftGroup=${weriftGroup}\nstdout=${stdout}\nstderr=${stderr}`,
    );
    return {
      weriftGroup,
      weriftPeerSignatureScheme,
      bssl,
      received,
      stderr,
      stdout,
      wire,
    };
  } finally {
    clientProc.kill("SIGTERM");
    server.close();
  }
}

/**
 * werift DtlsClient against a `dtls13_echo server` whose handshake is expected
 * to fail (e.g. no shared group). Resolves with the werift error and the
 * harness exit code / stderr once both sides gave up.
 */
export async function weriftClientToBsslServerExpectFailure(params: {
  logName: string;
  namedGroups?: readonly Dtls13NamedGroups[];
  echo?: EchoOptions;
}): Promise<{
  weriftError: Error;
  bsslExitCode: number | null;
  stderr: string;
}> {
  const { certPath, keyPath } = writeCerts();
  const port = 45000 + Math.floor(Math.random() * 1000);

  const serverProc = spawnEcho([
    ...echoOptionArgs(params.echo),
    "server",
    String(port),
    certPath,
    keyPath,
  ]);
  let stderr = "";
  serverProc.stderr.on("data", (d) => {
    stderr += d.toString();
  });
  const exited = new Promise<number | null>((resolve) => {
    serverProc.on("exit", (code) => resolve(code));
  });

  await new Promise((r) => setTimeout(r, 200));

  const transport = await UdpTransport.init("udp4");
  transport.rinfo = { address: "127.0.0.1", port };

  const client = new DtlsClient({
    transport,
    cert: certPem,
    key: keyPem,
    protocolVersions: [DtlsVersion.V1_3],
    addressValidation: "none",
    ...(params.namedGroups ? { namedGroups: params.namedGroups } : {}),
  });

  try {
    const weriftError = await new Promise<Error>((resolve, reject) => {
      const timer = setTimeout(() => {
        const msg = `expected handshake failure, got none\nstderr=${stderr}`;
        interopLog(`${params.logName}-timeout`, msg);
        reject(new Error(msg));
      }, 15_000);
      client.onConnect.subscribe(() => {
        clearTimeout(timer);
        const msg = `handshake unexpectedly succeeded\nstderr=${stderr}`;
        interopLog(`${params.logName}-connected`, msg);
        reject(new Error(msg));
      });
      client.onError.subscribe((e) => {
        clearTimeout(timer);
        resolve(e);
      });
      client.connect().catch((e) => {
        clearTimeout(timer);
        resolve(e instanceof Error ? e : new Error(String(e)));
      });
    });
    const bsslExitCode = await Promise.race([
      exited,
      new Promise<null>((r) => setTimeout(() => r(null), 5_000)),
    ]);
    interopLog(
      `${params.logName}-ok`,
      `expected failure: ${weriftError.message}\nbssl exit=${bsslExitCode}\nstderr=${stderr}`,
    );
    return { weriftError, bsslExitCode, stderr };
  } finally {
    client.close();
    serverProc.kill("SIGTERM");
  }
}
