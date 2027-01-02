/**
 * Compares the experimental post-quantum peer authentication methods of
 * `PeerConfig.dtls.experimentalPeerAuthentication` between two werift peers in one process:
 * time to media / DataChannel, SDP and DTLS bytes, and CPU time.
 * Results and their reading: docs/security/post-quantum-peer-authentication.md.
 *
 *   npm run pq-peer-auth            (all conditions and the CPU part)
 *   ... -- --runs 40 --only delay   (one part: loopback | delay | loss | cpu)
 *
 * Both peers talk through a UDP relay on 127.0.0.1 that adds the delay and the
 * loss to every datagram (STUN, DTLS, SRTP) and parses what passes. Offer and
 * answer are delivered after the same one-way delay. Every method uses the
 * same DTLS version, MTU, `hybridKeyShares` and network seed per run.
 */
import { generateKeyPairSync } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { cpus } from "node:os";
import { parseArgs } from "node:util";
import {
  createMlDsa44Certificate,
  HpkeRecipientKey,
  hpkeEncapsulate,
} from "../packages/dtls/src/internal";
import {
  createClientKeyShare,
  createServerKeyShare,
  deriveClientSharedSecret,
} from "../packages/dtls/src/cipher/tls13/keyExchange";
import {
  parseCertAndKey,
  signCertificateVerify,
  verifyCertificateVerify,
} from "../packages/dtls/src/cipher/tls13/signature";
import { createSelfSignedCertificatePem } from "../packages/dtls/src/context/certificate";
import {
  type DtlsKeyExchange,
  type DtlsPeerAuthentication,
  DtlsVersion,
  MediaStreamTrack,
  RTCPeerConnection,
  RtpHeader,
  RtpPacket,
} from "../packages/webrtc/src";
import { seededRandom } from "../packages/pbt/src";

type Method = {
  name: string;
  peerAuthentication?: DtlsPeerAuthentication;
  keyExchange: DtlsKeyExchange;
};
const METHODS: Method[] = [
  { name: "baseline (ECDSA)", keyExchange: "hybrid-required" },
  {
    name: "A1 ML-DSA-44",
    keyExchange: "hybrid-required",
    peerAuthentication: "ml-dsa-44",
  },
  {
    name: "A2 unsigned + ML-DSA-44",
    keyExchange: "hybrid-required",
    peerAuthentication: "ml-dsa-44-unsigned",
  },
  {
    name: "B SDP HPKE + PSK",
    keyExchange: "hybrid-required",
    peerAuthentication: "sdp-hpke-required",
  },
  {
    name: "B' SDP HPKE + PSK, X25519 KEX",
    keyExchange: "classic",
    peerAuthentication: "sdp-hpke-required",
  },
];

type Condition = {
  name: string;
  oneWayDelayMs: number;
  lossRate: number;
  /** Connections at the same time; 1 where CPU time dominates. */
  concurrency: number;
};
const CONDITIONS: Condition[] = [
  { name: "loopback", oneWayDelayMs: 0, lossRate: 0, concurrency: 1 },
  { name: "delay", oneWayDelayMs: 50, lossRate: 0, concurrency: 15 },
  { name: "loss", oneWayDelayMs: 50, lossRate: 0.05, concurrency: 15 },
];

/** Handshake records (epoch 0 and 2) of one direction. */
type Wire = { bytes: number; datagrams: number; records: number };
type Flight = Wire & { from: "client" | "server" };

/** Bytes and number of the plaintext and epoch-2 records in a datagram. */
function handshakeRecords(data: Buffer) {
  let records = 0;
  let bytes = 0;
  for (let at = 0; at < data.length; ) {
    const first = data[at];
    let length: number;
    let handshake: boolean;
    if ((first & 0xe0) === 0x20) {
      // DTLSCiphertext unified header (RFC 9147 §4): 001CSLEE
      const header = 1 + (first & 0x08 ? 2 : 1) + (first & 0x04 ? 2 : 0);
      length =
        first & 0x04
          ? header + data.readUInt16BE(at + header - 2)
          : data.length - at;
      handshake = (first & 0x03) === 2;
    } else {
      length = 13 + data.readUInt16BE(at + 11);
      handshake = first === 22;
    }
    if (handshake) {
      records++;
      bytes += length;
    }
    at += length;
  }
  return { records, bytes };
}

const bind = (socket: Socket) =>
  new Promise<number>((resolve) =>
    socket.bind(0, "127.0.0.1", () => resolve(socket.address().port)),
  );

/** UDP relay between two 127.0.0.1 ports, with delay and seeded loss. */
class Relay {
  /** Faces the offerer / the answerer; each is advertised as the other peer. */
  private readonly sockets = [createSocket("udp4"), createSocket("udp4")];
  private readonly targets: number[] = [];
  readonly flights: Flight[] = [];
  private readonly random;
  private readonly condition: Condition;
  private closed = false;

  constructor(condition: Condition, seed: number) {
    this.condition = condition;
    this.random = seededRandom(seed);
  }

  async open() {
    const ports = await Promise.all(this.sockets.map(bind));
    this.sockets.forEach((socket, side) => {
      socket.on("message", (data) => this.forward(side, data));
    });
    return ports;
  }

  /** The SDP of peer `side`, with its candidate replaced by the relay's port. */
  rewrite(sdp: string, side: number, relayPort: number) {
    return sdp
      .split("\r\n")
      .filter(
        (line) => !/^a=candidate:/.test(line) || / 127\.0\.0\.1 /.test(line),
      )
      .map((line) =>
        line.replace(
          /^(a=candidate:.* 127\.0\.0\.1) (\d+) /,
          (_all, head: string, port: string) => {
            this.targets[side] = Number(port);
            return `${head} ${relayPort} `;
          },
        ),
      )
      .join("\r\n");
  }

  private forward(from: number, data: Buffer) {
    // DTLS first byte range of RFC 7983. The answerer is the DTLS client.
    if (data[0] >= 20 && data[0] <= 63) this.count(from, data);
    if (this.random.chance(this.condition.lossRate)) return;
    const send = () => {
      const to = 1 - from;
      if (!this.closed && this.targets[to]) {
        this.sockets[to].send(data, this.targets[to], "127.0.0.1");
      }
    };
    if (this.condition.oneWayDelayMs === 0) send();
    else setTimeout(send, this.condition.oneWayDelayMs);
  }

  private count(from: number, data: Buffer) {
    const { records, bytes } = handshakeRecords(data);
    if (!records) return;
    const direction = from === 1 ? "client" : "server";
    let flight = this.flights.at(-1);
    if (flight?.from !== direction) {
      flight = { from: direction, bytes: 0, datagrams: 0, records: 0 };
      this.flights.push(flight);
    }
    flight.bytes += bytes;
    flight.records += records;
    flight.datagrams++;
  }

  close() {
    this.closed = true;
    for (const socket of this.sockets) socket.close();
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Result = {
  /** From before createOffer() to the first decrypted RTP. */
  mediaAtOfferer: number;
  mediaAtAnswerer: number;
  /** DataChannel open on both sides. */
  dataChannel: number;
  mediaBeforeDtls: boolean;
  /** From ICE connected to DTLS connected, each on both sides. */
  dtlsAfterIce: number;
  offerBytes: number;
  answerBytes: number;
  flights: Flight[];
  cpuMs: number;
};

async function connect(
  method: Method,
  condition: Condition,
  seed: number,
): Promise<Result> {
  const relay = new Relay(condition, seed);
  const [port0, port1] = await relay.open();
  const cpuStart = process.cpuUsage();
  const start = performance.now();
  const elapsed = () => performance.now() - start;
  const config = {
    iceServers: [],
    iceUseDefaultStunServer: false,
    iceUseIpv6: false,
    iceInterfaceAddresses: { udp4: "127.0.0.1" },
    iceAdditionalHostAddresses: ["127.0.0.1"],
    bundlePolicy: "max-bundle" as const,
    dtls: {
      protocolVersions: [DtlsVersion.V1_3],
      keyExchange: method.keyExchange,
      hybridKeyShares: "auto" as const,
      ...(method.peerAuthentication
        ? { experimentalPeerAuthentication: method.peerAuthentication }
        : {}),
    },
  };
  const peers = [new RTCPeerConnection(config), new RTCPeerConnection(config)];
  const [offerer, answerer] = peers;
  const timers: NodeJS.Timeout[] = [];
  try {
    const media = peers.map((pc) => {
      const track = new MediaStreamTrack({ kind: "video" });
      const transceiver = pc.addTransceiver(track);
      let sequenceNumber = 0;
      timers.push(
        setInterval(() => {
          sequenceNumber++;
          track.writeRtp(
            new RtpPacket(
              new RtpHeader({
                sequenceNumber,
                timestamp: sequenceNumber * 450,
                payloadType: 96,
                ssrc: 1,
              }),
              Buffer.alloc(200),
            ),
          );
        }, 5),
      );
      return new Promise<{ at: number; dtls: string }>((resolve) => {
        transceiver.onTrack.subscribe((remote) => {
          remote.onReceiveRtp.once(() =>
            resolve({ at: elapsed(), dtls: pc.dtlsTransports[0].state }),
          );
        });
      });
    });
    const opened = (channel: {
      readyState: string;
      stateChanged: { subscribe(listener: (state: string) => void): unknown };
    }) =>
      new Promise<void>((resolve) => {
        if (channel.readyState === "open") resolve();
        channel.stateChanged.subscribe((state) => {
          if (state === "open") resolve();
        });
      });
    const localOpen = opened(offerer.createDataChannel("dc"));
    const remoteOpen = new Promise<void>((resolve) => {
      answerer.onDataChannel.subscribe((channel) => {
        void opened(channel).then(resolve);
      });
    });
    const iceConnected = Promise.all(
      peers.map((pc) =>
        pc.iceConnectionStateChange.watch((state) => state === "connected"),
      ),
    ).then(elapsed);
    const dataChannel = Promise.all([localOpen, remoteOpen]).then(elapsed);

    await offerer.setLocalDescription(await offerer.createOffer());
    const offer = offerer.localDescription!.sdp;
    await sleep(condition.oneWayDelayMs);
    await answerer.setRemoteDescription({
      type: "offer",
      sdp: relay.rewrite(offer, 0, port1),
    });
    await answerer.setLocalDescription(await answerer.createAnswer());
    const answer = answerer.localDescription!.sdp;
    await sleep(condition.oneWayDelayMs);
    await offerer.setRemoteDescription({
      type: "answer",
      sdp: relay.rewrite(answer, 1, port0),
    });

    const dtlsConnected = Promise.all(
      peers.map(async ({ dtlsTransports: [dtls] }) => {
        if (dtls.state === "connected") return;
        await dtls.onStateChange.watch((state) => state === "connected");
      }),
    ).then(elapsed);

    const done = Promise.all([
      media[0],
      media[1],
      dataChannel,
      iceConnected,
      dtlsConnected,
    ] as const);
    const timeout = new Promise<never>((_resolve, reject) => {
      timers.push(
        setTimeout(
          () => reject(new Error(`${method.name}: timed out`)),
          30_000,
        ),
      );
    });
    const [atOfferer, atAnswerer, dataChannelAt, iceAt, dtlsAt] =
      await Promise.race([done, timeout]);
    const cpu = process.cpuUsage(cpuStart);
    return {
      mediaAtOfferer: atOfferer.at,
      mediaAtAnswerer: atAnswerer.at,
      dataChannel: dataChannelAt,
      dtlsAfterIce: dtlsAt - iceAt,
      mediaBeforeDtls:
        atOfferer.dtls !== "connected" || atAnswerer.dtls !== "connected",
      offerBytes: Buffer.byteLength(offer),
      answerBytes: Buffer.byteLength(answer),
      flights: relay.flights,
      cpuMs: (cpu.user + cpu.system) / 1000,
    };
  } finally {
    for (const timer of timers) clearInterval(timer);
    await Promise.allSettled(peers.map((pc) => pc.close()));
    relay.close();
  }
}

const quantile = (values: number[], q: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
};
const median = (values: number[]) => quantile(values, 0.5);
/** "median (p10–p90)". */
const spread = (values: number[], digits = 0) =>
  `${median(values).toFixed(digits)} (${quantile(values, 0.1).toFixed(digits)}–${quantile(values, 0.9).toFixed(digits)})`;

function printTable(header: string[], rows: (string | number)[][]) {
  const line = (cells: (string | number)[]) => `| ${cells.join(" | ")} |`;
  console.log(line(header));
  console.log(line(header.map(() => "---")));
  for (const row of rows) console.log(line(row));
  console.log();
}

const totalOf = (flights: Flight[], from: Flight["from"]) =>
  flights
    .filter((flight) => flight.from === from)
    .reduce(
      (sum, { bytes, datagrams, records }) => ({
        bytes: sum.bytes + bytes,
        datagrams: sum.datagrams + datagrams,
        records: sum.records + records,
      }),
      { bytes: 0, datagrams: 0, records: 0 },
    );

const recordsOf = (flights: Flight[]) =>
  flights.reduce((sum, { records }) => sum + records, 0);

async function measure(condition: Condition, runs: number) {
  const results = new Map<Method, Result[]>(METHODS.map((m) => [m, []]));
  // Warm up the JIT, then interleave the methods so that drift hits all alike
  const lossless = new Map<Method, number>();
  for (const method of METHODS) {
    const { flights } = await connect(method, CONDITIONS[0], 0);
    lossless.set(method, recordsOf(flights));
  }
  const jobs = Array.from({ length: runs }, (_, run) =>
    METHODS.map((method) => ({ method, seed: run + 1 })),
  ).flat();
  let failures = 0;
  await Promise.all(
    Array.from({ length: condition.concurrency }, async () => {
      for (let job = jobs.shift(); job; job = jobs.shift()) {
        try {
          const { method, seed } = job;
          results.get(method)!.push(await connect(method, condition, seed));
        } catch (error) {
          failures++;
          console.error(String(error));
        }
      }
    }),
  );

  console.log(
    `## ${condition.name}: one-way delay ${condition.oneWayDelayMs} ms, loss ${condition.lossRate * 100}%, ${runs} runs, ${failures} failed\n`,
  );
  const rows = [...results].map(([method, list]) => {
    const of = (value: (result: Result) => number) => list.map(value);
    const client = list.map(({ flights }) => totalOf(flights, "client"));
    const server = list.map(({ flights }) => totalOf(flights, "server"));
    return [
      method.name,
      spread(of((r) => r.mediaAtOfferer)),
      spread(of((r) => r.mediaAtAnswerer)),
      spread(of((r) => r.dataChannel)),
      spread(of((r) => r.dtlsAfterIce)),
      `${list.filter((r) => r.mediaBeforeDtls).length}/${list.length}`,
      `${median(client.map((w) => w.bytes))} / ${median(server.map((w) => w.bytes))}`,
      `${median(client.map((w) => w.datagrams))} / ${median(server.map((w) => w.datagrams))}`,
      `${median(client.map((w) => w.records))} / ${median(server.map((w) => w.records))}`,
      spread(of((r) => recordsOf(r.flights) - lossless.get(method)!)),
      ...(condition.concurrency === 1
        ? [
            spread(
              of((r) => r.cpuMs),
              1,
            ),
          ]
        : []),
    ];
  });
  printTable(
    [
      "method",
      "first media at offerer, ms",
      "first media at answerer, ms",
      "DataChannel open, ms",
      "ICE to DTLS connected, ms",
      "media before DTLS",
      "handshake bytes client / server",
      "datagrams",
      "records",
      "records sent again",
      ...(condition.concurrency === 1 ? ["process CPU, ms"] : []),
    ],
    rows,
  );
  if (condition.name !== "loopback") return;
  printTable(
    ["method", "offer bytes", "answer bytes", "flights (bytes in datagrams)"],
    [...results].map(([method, list]) => [
      method.name,
      median(list.map((r) => r.offerBytes)),
      median(list.map((r) => r.answerBytes)),
      list[0].flights
        .map(({ from, bytes, datagrams }) => `${from} ${bytes} in ${datagrams}`)
        .join(", "),
    ]),
  );
}

function measureCpu() {
  const transcript = Buffer.alloc(4096, 1);
  const info = Buffer.alloc(64, 2);
  /** `prepare` runs outside the measured time. */
  const time = <T>(run: (prepared: T) => unknown, prepare?: () => T) => {
    for (let i = 0; i < 50; i++) run(prepare?.() as T);
    const samples = Array.from({ length: 500 }, () => {
      const prepared = prepare?.() as T;
      const start = performance.now();
      run(prepared);
      return (performance.now() - start) * 1000;
    });
    return spread(samples);
  };
  const signer = ({ certPem, keyPem }: { certPem: string; keyPem: string }) => {
    const { certDer } = parseCertAndKey(certPem, keyPem);
    const sign = () => signCertificateVerify(keyPem, true, transcript);
    const { algorithm, signature } = sign();
    return {
      sign,
      verify: () => {
        if (
          !verifyCertificateVerify(
            certDer,
            algorithm,
            signature,
            true,
            transcript,
          )
        ) {
          throw new Error("the signature did not verify");
        }
      },
    };
  };
  const ecdsaCert = () => {
    const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
    return {
      certPem: createSelfSignedCertificatePem({
        ...keys,
        signatureAlgorithm: "ecdsa-sha256",
        name: [["CN", "werift"]],
        notBefore: new Date(0),
        notAfter: new Date(4e12),
      }),
      keyPem: keys.privateKey.export({
        type: "pkcs8",
        format: "pem",
      }) as string,
    };
  };
  const mlDsaCert = () => createMlDsa44Certificate({});
  const unsignedCert = () => createMlDsa44Certificate({ unsigned: true });
  const ecdsa = signer(ecdsaCert());
  const mlDsa = signer(mlDsaCert());
  const { publicKey } = new HpkeRecipientKey();
  const share = (group: 0x001d | 0x11ec) => () => {
    const client = createClientKeyShare(group);
    const server = createServerKeyShare(group, client.keyExchange);
    deriveClientSharedSecret(client, server.keyExchange);
  };
  console.log("## CPU time per operation, µs\n");
  printTable(
    ["operation", "median (p10–p90)"],
    [
      ["ECDSA P-256 key + self-signed certificate", time(ecdsaCert)],
      ["ML-DSA-44 key + self-signed certificate (A1)", time(mlDsaCert)],
      ["ML-DSA-44 key + unsigned certificate (A2)", time(unsignedCert)],
      ["ECDSA P-256 CertificateVerify sign", time(ecdsa.sign)],
      ["ECDSA P-256 CertificateVerify verify", time(ecdsa.verify)],
      ["ML-DSA-44 CertificateVerify sign", time(mlDsa.sign)],
      ["ML-DSA-44 CertificateVerify verify", time(mlDsa.verify)],
      ["HPKE key pair (offerer)", time(() => new HpkeRecipientKey())],
      [
        "HPKE encapsulate (answerer)",
        time(() => hpkeEncapsulate(publicKey, info)),
      ],
      [
        "HPKE decapsulate (offerer)",
        time(
          ({ recipient, enc }) => recipient.open(enc, info),
          () => {
            const recipient = new HpkeRecipientKey();
            const { enc } = hpkeEncapsulate(recipient.publicKey, info);
            return { recipient, enc };
          },
        ),
      ],
      ["DTLS key exchange X25519, both sides", time(share(0x001d))],
      ["DTLS key exchange X25519MLKEM768, both sides", time(share(0x11ec))],
    ],
  );
}

async function main() {
  const { values } = parseArgs({
    options: { runs: { type: "string" }, only: { type: "string" } },
  });
  const runs = Number(values.runs ?? 30);
  if (!Number.isInteger(runs) || runs < 1) throw new Error("invalid --runs");
  const parts = [...CONDITIONS.map(({ name }) => name), "cpu"];
  if (values.only && !parts.includes(values.only)) {
    throw new Error(`--only must be one of ${parts.join(", ")}`);
  }
  const selected = (name: string) => !values.only || values.only === name;
  console.log(
    `Node ${process.version}, OpenSSL ${process.versions.openssl}, ${cpus()[0].model}\n`,
  );
  if (selected("cpu")) measureCpu();
  for (const condition of CONDITIONS) {
    if (selected(condition.name)) await measure(condition, runs);
  }
}

await main();
