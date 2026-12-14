/// <reference types="vite/client" />

import Bowser from "bowser";
import { Peer, WebSocketTransport } from "protoo-client";

const browser = Bowser.getParser(window.navigator.userAgent);
export const browserName = browser.getBrowserName();
export const isFirefox = browserName === "Firefox";

/**
 * Why a test is skipped in Firefox: werift bugs that Firefox exposes. Each
 * reason starts with a fixed tag and the first 8 characters of the ticket ID.
 * When the ticket is fixed, find its skips with
 * `grep -rn "firefox-known:<name>" e2e/tests` and remove them.
 */
export const firefoxKnownIssue = {} as const;

/**
 * Why a test is skipped in Firefox: the test relies on something Firefox (or
 * its Playwright build) does not provide. No ticket: these stay skipped.
 */
export const firefoxUnsupported = {
  h264: "[firefox-unsupported:h264] Playwright の Firefox は H.264（OpenH264 プラグイン）を持たない",
  encodedStreams:
    "[firefox-unsupported:encoded-streams] Chrome 独自の RTCRtpReceiver.createEncodedStreams() で RED を読む",
  turnsIpLiteral:
    "[firefox-unsupported:turns-ip-literal] Firefox の TURNS は FQDN と信頼済み証明書が必要（e2e の TURN は 127.0.0.1 と自己署名証明書）",
  renomination:
    "[firefox-unsupported:renomination] Firefox (nICEr) は ICE renomination を実装していない（自身の SDP に a=ice-options:renomination を出さず、STUN の NOMINATION 属性も扱わない）",
  lateTrickleAfterCompleted:
    '[firefox-unsupported:late-trickle-after-completed] Firefox は ICE stream の完了（指名）後に trickle された候補を捨てる（MOZ_LOG: "Trickle candidate is redundant ... because it is completed"、nICEr の R_ALREADY）ため、指名後に host 経路が生まれない',
  lowerPriorityNomination:
    "[firefox-unsupported:lower-priority-nomination] Firefox (nICEr, controlled) は指名済みペアより優先度の低いペアの USE-CANDIDATE を無視する（nr_ice_component_nominated_pair）ため、host から relay への切り替えに追従しない",
} as const;

type FirefoxSkipReason =
  | (typeof firefoxKnownIssue)[keyof typeof firefoxKnownIssue]
  | (typeof firefoxUnsupported)[keyof typeof firefoxUnsupported];

/**
 * `it` for a test that is skipped in Firefox: there it becomes `it.skip`
 * with `reason` (a {@link firefoxKnownIssue} / {@link firefoxUnsupported}
 * entry) before the name, so the run record shows why. Other browsers get
 * `it` and the unchanged name. Use it as `itSkipOnFirefox(reason)(name, fn,
 * timeout)`.
 */
export function itSkipOnFirefox(reason: FirefoxSkipReason): typeof it {
  if (!isFirefox) return it;
  const skip = (name: string, ...rest: unknown[]) =>
    it.skip(`${reason} | ${name}`, ...(rest as [() => void]));
  return skip as unknown as typeof it;
}
const e2ePort = import.meta.env.VITE_E2E_PORT ?? "8886";
const e2eBaseUrl = `http://127.0.0.1:${e2ePort}`;

console.log({ browserName, version: browser.getBrowserVersion() });

const transport = new WebSocketTransport(`ws://localhost:${e2ePort}`);
export const peer = new Peer(transport);

/**
 * Wait until the video frame pixels change (decoded motion / content).
 * Throws if no change within timeoutMs so E2E does not hang forever.
 */
export async function waitVideoPlay(
  track: MediaStreamTrack,
  timeoutMs = 30_000,
) {
  const video = document.createElement("video");
  const media = new MediaStream([track]);
  video.srcObject = media;
  video.autoplay = true;
  video.muted = true;
  video.load();
  video.width = 100;
  video.height = 100;
  const canvas = document.createElement("canvas");
  document.body.appendChild(canvas);
  const context = canvas.getContext("2d")!;
  canvas.width = video.width;
  canvas.height = video.height;
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  const snapshot = await digestMessage(
    context.getImageData(0, 0, canvas.width, canvas.height).data,
  );

  const started = performance.now();
  for (;;) {
    if (performance.now() - started > timeoutMs) {
      video.pause();
      video.srcObject = null;
      canvas.remove();
      throw new Error(`waitVideoPlay timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 100));
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const data = await digestMessage(
      context.getImageData(0, 0, canvas.width, canvas.height).data,
    );

    if (snapshot !== data) break;
  }

  video.pause();
  video.srcObject = null;
  canvas.remove();
}

/**
 * Wait until AnalyserNode sees non-trivial audio energy (or timeout).
 * Used for Opus Packetizer E2E (scenario B).
 */
export async function waitAudioPlay(
  track: MediaStreamTrack,
  timeoutMs = 15_000,
) {
  // Remote WebRTC audio needs an element sink in some Chromium builds
  const audio = document.createElement("audio");
  audio.autoplay = true;
  audio.srcObject = new MediaStream([track]);
  document.body.appendChild(audio);
  // Do not wait for play(): Firefox resolves it only once the stream delivers
  // media, so a source that stops early would hang here past timeoutMs.
  // Autoplay policies may reject it; the Analyser still reads the MediaStream.
  audio.play().catch(() => {});

  const ctx = new AudioContext();
  const started = performance.now();
  // Firefox keeps resume() pending while it cannot start audio output (no
  // audio device, as in a container): bound the wait by timeoutMs too.
  const running = await Promise.race([
    ctx.resume().then(
      () => true,
      () => false,
    ),
    sleep(timeoutMs).then(() => false),
  ]);
  if (!running) {
    void ctx.close().catch(() => {});
    audio.pause();
    audio.srcObject = null;
    audio.remove();
    throw new Error(`waitAudioPlay: AudioContext did not start (${ctx.state})`);
  }
  const source = ctx.createMediaStreamSource(new MediaStream([track]));
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 512;
  source.connect(analyser);
  const data = new Uint8Array(analyser.frequencyBinCount);
  const timeData = new Uint8Array(analyser.fftSize);

  try {
    for (;;) {
      if (performance.now() - started > timeoutMs) {
        throw new Error("waitAudioPlay timed out");
      }
      analyser.getByteFrequencyData(data);
      analyser.getByteTimeDomainData(timeData);
      let sum = 0;
      let peak = 0;
      for (let i = 0; i < data.length; i++) sum += data[i];
      for (let i = 0; i < timeData.length; i++) {
        const d = Math.abs(timeData[i] - 128);
        if (d > peak) peak = d;
      }
      if (sum / data.length > 2 || peak > 2) {
        break;
      }
      await sleep(50);
    }
  } finally {
    source.disconnect();
    await ctx.close();
    audio.pause();
    audio.srcObject = null;
    audio.remove();
  }
}

/**
 * Prefer a single codec via setCodecPreferences when the browser supports it.
 * For H.264, prefer packetization-mode=1 entries first (mode=0 is out of scope).
 */
export function preferCodec(
  transceiver: RTCRtpTransceiver,
  mimeIncludes: string,
  kind?: "audio" | "video",
) {
  const resolvedKind =
    kind ??
    transceiver.receiver?.track?.kind ??
    transceiver.sender?.track?.kind;
  if (resolvedKind !== "audio" && resolvedKind !== "video") {
    return;
  }
  const caps = RTCRtpSender.getCapabilities(resolvedKind);
  if (!caps?.codecs?.length) {
    return;
  }
  const lower = mimeIncludes.toLowerCase();
  let preferred = caps.codecs.filter((c) =>
    c.mimeType.toLowerCase().includes(lower),
  );
  if (preferred.length === 0) {
    return;
  }
  if (lower.includes("h264")) {
    const mode1 = preferred.filter((c) =>
      (c.sdpFmtpLine ?? "").includes("packetization-mode=1"),
    );
    if (mode1.length > 0) {
      preferred = mode1;
    }
  }
  const rest = caps.codecs.filter(
    (c) => !c.mimeType.toLowerCase().includes(lower),
  );
  try {
    (transceiver as any).setCodecPreferences([...preferred, ...rest]);
  } catch {
    // ignore if browser rejects
  }
}

/** Inbound RTP stats: packets/bytes received (Chrome getStats). */
export async function getInboundRtpTotals(pc: RTCPeerConnection) {
  const report = await pc.getStats();
  let packetsReceived = 0;
  let bytesReceived = 0;
  report.forEach((stat) => {
    if (stat.type === "inbound-rtp") {
      const s = stat as RTCInboundRtpStreamStats & {
        packetsReceived?: number;
        bytesReceived?: number;
      };
      packetsReceived += s.packetsReceived ?? 0;
      bytesReceived += s.bytesReceived ?? 0;
    }
  });
  return { packetsReceived, bytesReceived };
}

export async function waitInboundRtp(
  pc: RTCPeerConnection,
  minPackets = 5,
  timeoutMs = 30_000,
) {
  const started = performance.now();
  for (;;) {
    const totals = await getInboundRtpTotals(pc);
    if (totals.packetsReceived >= minPackets) {
      return totals;
    }
    if (performance.now() - started > timeoutMs) {
      throw new Error(
        `waitInboundRtp timed out: packets=${totals.packetsReceived}`,
      );
    }
    await sleep(100);
  }
}

/** Inbound video decode stats summed over inbound-rtp video streams (Chrome getStats). */
export type InboundVideoDecodeStats = {
  packetsReceived: number;
  packetsLost: number;
  framesReceived: number;
  framesDecoded: number;
  keyFramesDecoded: number;
  framesDropped: number;
  frameWidth?: number;
  frameHeight?: number;
  pliCount: number;
  firCount: number;
  nackCount: number;
  decoderImplementation?: string;
};

export async function getInboundVideoDecodeStats(
  pc: RTCPeerConnection,
): Promise<InboundVideoDecodeStats> {
  const report = await pc.getStats();
  const totals: InboundVideoDecodeStats = {
    packetsReceived: 0,
    packetsLost: 0,
    framesReceived: 0,
    framesDecoded: 0,
    keyFramesDecoded: 0,
    framesDropped: 0,
    pliCount: 0,
    firCount: 0,
    nackCount: 0,
  };
  report.forEach((stat) => {
    if (stat.type !== "inbound-rtp" || stat.kind !== "video") return;
    totals.packetsReceived += stat.packetsReceived ?? 0;
    totals.packetsLost += stat.packetsLost ?? 0;
    totals.framesReceived += stat.framesReceived ?? 0;
    totals.framesDecoded += stat.framesDecoded ?? 0;
    totals.keyFramesDecoded += stat.keyFramesDecoded ?? 0;
    totals.framesDropped += stat.framesDropped ?? 0;
    totals.pliCount += stat.pliCount ?? 0;
    totals.firCount += stat.firCount ?? 0;
    totals.nackCount += stat.nackCount ?? 0;
    totals.frameWidth ??= stat.frameWidth;
    totals.frameHeight ??= stat.frameHeight;
    totals.decoderImplementation ??= stat.decoderImplementation;
  });
  return totals;
}

/** Wait until Chrome has decoded at least `minFrames` video frames. */
export async function waitFramesDecoded(
  pc: RTCPeerConnection,
  minFrames: number,
  timeoutMs = 30_000,
) {
  const started = performance.now();
  for (;;) {
    const stats = await getInboundVideoDecodeStats(pc);
    if (stats.framesDecoded >= minFrames) {
      return stats;
    }
    if (performance.now() - started > timeoutMs) {
      throw new Error(`waitFramesDecoded timed out: ${JSON.stringify(stats)}`);
    }
    await sleep(200);
  }
}

/**
 * Attach a muted <video> to `track` and wait until playback advances
 * (`currentTime` moves and intrinsic size is known).
 */
export async function waitVideoElementPlayback(
  track: MediaStreamTrack,
  timeoutMs = 30_000,
) {
  const video = document.createElement("video");
  video.muted = true;
  video.autoplay = true;
  video.srcObject = new MediaStream([track]);
  document.body.appendChild(video);
  try {
    await video.play().catch(() => {});
    const started = performance.now();
    let firstTime: number | undefined;
    for (;;) {
      if (video.videoWidth > 0 && video.currentTime > 0) {
        firstTime ??= video.currentTime;
        if (video.currentTime - firstTime >= 1) {
          return {
            videoWidth: video.videoWidth,
            videoHeight: video.videoHeight,
            currentTime: video.currentTime,
          };
        }
      }
      if (performance.now() - started > timeoutMs) {
        throw new Error(
          `waitVideoElementPlayback timed out: size=${video.videoWidth}x${video.videoHeight} currentTime=${video.currentTime}`,
        );
      }
      await sleep(100);
    }
  } finally {
    video.pause();
    video.srcObject = null;
    video.remove();
  }
}

/**
 * Arrange: Node offers a sendonly media section on `label`; Chrome answers
 * (preferring `mimeIncludes`) and resolves with the received track.
 */
export async function connectToServerOffer(
  label: string,
  mimeIncludes: string,
  kind: "audio" | "video",
) {
  await ensurePeerConnected();
  const pc = new RTCPeerConnection({
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
  });
  pc.onicecandidate = ({ candidate }) => {
    peer
      .request(label, { type: "candidate", payload: candidate })
      .catch(() => {});
  };
  const received = new Promise<MediaStreamTrack>((resolve) => {
    pc.ontrack = (ev) => resolve(ev.track);
  });

  const offer = await peer.request(label, { type: "init" });
  await pc.setRemoteDescription(offer);
  for (const transceiver of pc.getTransceivers()) {
    preferCodec(transceiver, mimeIncludes, kind);
  }
  await pc.setLocalDescription(await pc.createAnswer());
  await peer.request(label, { type: "answer", payload: pc.localDescription });

  return { pc, track: await received };
}

/** Ask the server handler to release its resources; never throws. */
export async function requestServerDone(label: string) {
  try {
    await peer.request(label, { type: "done" });
  } catch (error) {
    console.warn(`server done cleanup failed for ${label}`, error);
  }
}

async function digestMessage(data: Uint8ClampedArray) {
  const buffer = new ArrayBuffer(data.byteLength);
  new Uint8Array(buffer).set(data);
  const hashBuffer = await crypto.subtle.digest("SHA-1", buffer); // hash the message
  const hashArray = Array.from(new Uint8Array(hashBuffer)); // convert buffer to byte array
  const hashHex = hashArray
    .map((b) => b.toString(16).padStart(2, "0"))
    .join(""); // convert bytes to hex string
  return hashHex;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export type TurnRelayConfig = {
  turn: {
    udpUrl: string;
    tcpUrl: string;
    tlsUrl: string;
    username: string;
    credential: string;
  };
};

export type SelectedRelayCandidatePair = {
  localCandidateType?: string;
  remoteCandidateType?: string;
  localCandidateProtocol?: string;
  remoteCandidateProtocol?: string;
  localCandidateTcpType?: string;
  remoteCandidateTcpType?: string;
  localRelayProtocol?: string;
  remoteRelayProtocol?: string;
};

export type PeerConnectionDiagnostics = {
  connectionState: RTCPeerConnectionState;
  iceConnectionState: RTCIceConnectionState;
  iceGatheringState: RTCIceGatheringState;
  signalingState: RTCSignalingState;
  localCandidateLines: string[];
  remoteCandidateLines: string[];
  selectedCandidatePair?: SelectedRelayCandidatePair;
};

export async function ensurePeerConnected() {
  if (!peer.connected) {
    await new Promise<void>((resolve) => peer.on("open", resolve));
  }
}

export async function getTurnRelayConfig(): Promise<TurnRelayConfig> {
  const response = await fetch(`${e2eBaseUrl}/turn-config`);
  if (!response.ok) {
    throw new Error(`failed to fetch turn relay config: ${response.status}`);
  }
  return response.json() as Promise<TurnRelayConfig>;
}

export function waitForIceGatheringComplete(
  connection: RTCPeerConnection,
  timeoutMs = 20_000,
) {
  if (connection.iceGatheringState === "complete") {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      connection.removeEventListener(
        "icegatheringstatechange",
        handleIceGatheringStateChange,
      );
      reject(new Error("ICE gathering did not complete in time"));
    }, timeoutMs);

    const handleIceGatheringStateChange = () => {
      if (connection.iceGatheringState !== "complete") {
        return;
      }
      clearTimeout(timer);
      connection.removeEventListener(
        "icegatheringstatechange",
        handleIceGatheringStateChange,
      );
      resolve();
    };

    connection.addEventListener(
      "icegatheringstatechange",
      handleIceGatheringStateChange,
    );
  });
}

export function waitForPeerConnection(
  connection: RTCPeerConnection,
  timeoutMs = 20_000,
) {
  if (connection.connectionState === "connected") {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      connection.removeEventListener(
        "connectionstatechange",
        handleStateChange,
      );
      reject(
        new Error(
          `peer connection did not connect: ${connection.connectionState}`,
        ),
      );
    }, timeoutMs);

    const handleStateChange = () => {
      if (connection.connectionState !== "connected") {
        return;
      }
      clearTimeout(timer);
      connection.removeEventListener(
        "connectionstatechange",
        handleStateChange,
      );
      resolve();
    };

    connection.addEventListener("connectionstatechange", handleStateChange);
  });
}

export function waitForDataChannelOpen(
  channel: RTCDataChannel,
  timeoutMs = 20_000,
) {
  if (channel.readyState === "open") {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      channel.removeEventListener("open", handleOpen);
      reject(new Error("data channel did not open in time"));
    }, timeoutMs);

    const handleOpen = () => {
      clearTimeout(timer);
      channel.removeEventListener("open", handleOpen);
      resolve();
    };

    channel.addEventListener("open", handleOpen);
  });
}

export async function expectMessage(
  channel: RTCDataChannel,
  expected: string,
  send: () => void,
) {
  const messagePromise = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      channel.removeEventListener("message", handleMessage);
      reject(new Error(`timed out waiting for "${expected}"`));
    }, 20_000);

    const handleMessage = (event: MessageEvent<string>) => {
      clearTimeout(timer);
      channel.removeEventListener("message", handleMessage);
      resolve(event.data);
    };

    channel.addEventListener("message", handleMessage, { once: true });
  });

  send();
  expect(await messagePromise).toBe(expected);
}

export async function getSelectedRelayCandidatePair(
  connection: RTCPeerConnection,
): Promise<SelectedRelayCandidatePair> {
  const stats = await connection.getStats();
  const statsMap = stats as unknown as Map<string, RTCStats>;
  const pair = findSelectedCandidatePair(stats);
  if (!pair) {
    throw new Error("selected ICE candidate pair was not found");
  }
  const selectedPair = pair as RTCStats & {
    localCandidateId?: string;
    remoteCandidateId?: string;
  };

  const localCandidate =
    selectedPair.localCandidateId !== undefined
      ? statsMap.get(selectedPair.localCandidateId)
      : undefined;
  const remoteCandidate =
    selectedPair.remoteCandidateId !== undefined
      ? statsMap.get(selectedPair.remoteCandidateId)
      : undefined;

  return {
    localCandidateType: readStatString(localCandidate, "candidateType"),
    remoteCandidateType: readStatString(remoteCandidate, "candidateType"),
    localCandidateProtocol: readStatString(localCandidate, "protocol"),
    remoteCandidateProtocol: readStatString(remoteCandidate, "protocol"),
    localCandidateTcpType: readStatString(localCandidate, "tcpType"),
    remoteCandidateTcpType: readStatString(remoteCandidate, "tcpType"),
    localRelayProtocol: readStatString(localCandidate, "relayProtocol"),
    remoteRelayProtocol: readStatString(remoteCandidate, "relayProtocol"),
  };
}

export async function getPeerConnectionDiagnostics(
  connection: RTCPeerConnection,
): Promise<PeerConnectionDiagnostics> {
  let selectedCandidatePair: SelectedRelayCandidatePair | undefined;
  try {
    selectedCandidatePair = await getSelectedRelayCandidatePair(connection);
  } catch {}

  return {
    connectionState: connection.connectionState,
    iceConnectionState: connection.iceConnectionState,
    iceGatheringState: connection.iceGatheringState,
    signalingState: connection.signalingState,
    localCandidateLines: getCandidateLines(connection.localDescription?.sdp),
    remoteCandidateLines: getCandidateLines(connection.remoteDescription?.sdp),
    selectedCandidatePair,
  };
}

export class Counter {
  private times: number;
  private finished: () => void;

  private now = 0;
  constructor(times: number, finished: () => void) {
    this.times = times;
    this.finished = finished;
  }

  done() {
    if (++this.now === this.times) {
      this.finished();
    }
  }
}

function findSelectedCandidatePair(report: RTCStatsReport) {
  const reportMap = report as unknown as Map<string, RTCStats>;
  const transport = [...reportMap.values()].find(
    (stat) =>
      stat.type === "transport" &&
      typeof readStatString(stat, "selectedCandidatePairId") === "string",
  );

  if (transport) {
    const selectedCandidatePairId = readStatString(
      transport,
      "selectedCandidatePairId",
    );
    if (selectedCandidatePairId) {
      const pair = reportMap.get(selectedCandidatePairId);
      if (pair) {
        return pair;
      }
    }
  }

  return [...reportMap.values()].find(
    (stat) =>
      stat.type === "candidate-pair" &&
      readStatBoolean(stat, "selected") === true,
  );
}

function readStatBoolean(stat: RTCStats | undefined, key: string) {
  return stat && key in stat
    ? Boolean((stat as unknown as Record<string, unknown>)[key])
    : undefined;
}

function readStatString(stat: RTCStats | undefined, key: string) {
  if (!stat || !(key in stat)) {
    return undefined;
  }
  const value = (stat as unknown as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

function getCandidateLines(sdp?: string) {
  if (!sdp) {
    return [];
  }
  return sdp
    .split(/\r?\n/)
    .filter(
      (line) =>
        line.startsWith("a=candidate:") || line === "a=end-of-candidates",
    );
}

export type RecordPlaybackKinds = "video" | "av" | "audio";

/**
 * Arrange: Chrome offers fake-camera / fake-microphone media (sendonly) plus
 * DataChannel "record" to the werift recorder handler `label`, and waits until
 * both are usable. "audio" sends only the microphone (Ogg Opus recording).
 */
export async function connectRecordPlayback(
  label: string,
  kinds: RecordPlaybackKinds,
) {
  await ensurePeerConnected();
  const stream = await navigator.mediaDevices.getUserMedia({
    video: kinds === "audio" ? false : { width: 640, height: 480 },
    audio: kinds !== "video",
  });
  const pc = new RTCPeerConnection({
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
  });
  pc.onicecandidate = ({ candidate }) => {
    peer
      .request(label, { type: "candidate", payload: candidate })
      .catch(() => {});
  };
  const dc = pc.createDataChannel("record");
  dc.binaryType = "arraybuffer";
  for (const track of stream.getTracks()) {
    const transceiver = pc.addTransceiver(track, { direction: "sendonly" });
    preferCodec(transceiver, track.kind === "video" ? "vp8" : "opus");
  }

  await pc.setLocalDescription(await pc.createOffer());
  await keepSendResolution(pc);
  const answer = await peer.request(label, {
    type: "init",
    payload: pc.localDescription,
  });
  await pc.setRemoteDescription(answer);
  await waitForPeerConnection(pc);
  await waitForDataChannelOpen(dc);

  const close = () => {
    for (const track of stream.getTracks()) track.stop();
    pc.close();
  };
  return { pc, dc, close };
}

/**
 * The recording tests compare the recorded size with the camera size, so keep
 * the encoder at the capture resolution. Without bandwidth feedback the
 * encoder starts from its start bitrate; Firefox shares it with the audio
 * stream and encodes the 640x480 camera at 320x240 in the "av" case.
 */
async function keepSendResolution(pc: RTCPeerConnection) {
  for (const sender of pc.getSenders()) {
    if (sender.track?.kind !== "video") continue;
    const parameters = sender.getParameters() as RTCRtpSendParameters & {
      degradationPreference?: "maintain-resolution";
    };
    parameters.degradationPreference = "maintain-resolution";
    await sender.setParameters(parameters);
  }
}

/**
 * Send "stop" on the record DataChannel and collect the file the server
 * returns as header JSON → binary chunks → eof JSON.
 */
export async function receiveRecordedFile(
  dc: RTCDataChannel,
  timeoutMs = 30_000,
) {
  return new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let expected: number | undefined;
    let received = 0;
    const timer = setTimeout(() => {
      finish();
      reject(
        new Error(
          `receiveRecordedFile timed out: ${received}/${expected ?? "?"} bytes`,
        ),
      );
    }, timeoutMs);
    const finish = () => {
      clearTimeout(timer);
      dc.removeEventListener("message", onMessage);
    };
    const onMessage = (event: MessageEvent) => {
      if (typeof event.data !== "string") {
        const chunk = new Uint8Array(event.data as ArrayBuffer);
        chunks.push(chunk);
        received += chunk.byteLength;
        return;
      }
      const message = JSON.parse(event.data);
      if (message.type === "header") {
        expected = message.size;
      } else if (message.type === "error") {
        finish();
        reject(new Error(`server failed to record: ${message.message}`));
      } else if (message.type === "eof") {
        finish();
        if (received !== expected) {
          reject(
            new Error(`recorded file size mismatch: ${received}/${expected}`),
          );
          return;
        }
        const file = new Uint8Array(received);
        let offset = 0;
        for (const chunk of chunks) {
          file.set(chunk, offset);
          offset += chunk.byteLength;
        }
        resolve(file);
      }
    };
    dc.addEventListener("message", onMessage);
    dc.send("stop");
  });
}

type MediaElementAudioCounters = {
  /** Chrome: bytes of audio the element decoded. */
  webkitAudioDecodedByteCount?: number;
};

function audioDecodedByteCount(element: HTMLMediaElement) {
  return (element as MediaElementAudioCounters).webkitAudioDecodedByteCount;
}

/**
 * Whether a media element that played to `ended` decoded audio, or undefined
 * when the browser has no decode counter (Firefox: its `mozHasAudio` only
 * says the media has an audio track). Tests that need decoded audio in every
 * browser decode the file with {@link decodeAudioFile}.
 */
function hasPlayedAudio(element: HTMLMediaElement) {
  const bytes = audioDecodedByteCount(element);
  return bytes === undefined ? undefined : bytes > 0;
}

export type WebmFilePlayback = {
  duration: number;
  videoWidth: number;
  videoHeight: number;
  /** currentTime when `ended` fired. */
  endedAt: number;
  totalVideoFrames: number;
  droppedVideoFrames: number;
  /** Chrome-only `webkitAudioDecodedByteCount` (undefined in other browsers). */
  audioDecodedBytes?: number;
  /** The element decoded audio (undefined: no counter): {@link hasPlayedAudio}. */
  audioDecoded?: boolean;
  /** Seek to the middle of the file completed and a frame was drawn. */
  seekedTo: number;
  /** Sum of RGB values at the seek target (0 means a black/empty frame). */
  seekedFrameLuma: number;
  error?: string;
};

/**
 * Play `file` as a WebM Blob in a muted <video> from start to `ended`, then
 * seek to the middle (uses Cues) and sample the drawn frame.
 */
export async function playWebmFile(
  file: Uint8Array<ArrayBuffer>,
  timeoutMs = 30_000,
) {
  const url = URL.createObjectURL(new Blob([file], { type: "video/webm" }));
  const video = document.createElement("video");
  video.muted = true;
  video.preload = "auto";
  document.body.appendChild(video);
  const waitEvent = (name: string) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`video "${name}" timed out`)),
        timeoutMs,
      );
      video.addEventListener(
        name,
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      video.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(
            new Error(
              `video error ${video.error?.code}: ${video.error?.message}`,
            ),
          );
        },
        { once: true },
      );
    });

  try {
    const loaded = waitEvent("loadedmetadata");
    video.src = url;
    await loaded;

    const ended = waitEvent("ended");
    await video.play();
    await ended;
    const endedAt = video.currentTime;
    const quality = video.getVideoPlaybackQuality();

    const seekedTo = video.duration / 2;
    const seeked = waitEvent("seeked");
    video.currentTime = seekedTo;
    await seeked;
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 48;
    const context = canvas.getContext("2d")!;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let seekedFrameLuma = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      seekedFrameLuma += pixels[i] + pixels[i + 1] + pixels[i + 2];
    }

    return {
      duration: video.duration,
      videoWidth: video.videoWidth,
      videoHeight: video.videoHeight,
      endedAt,
      totalVideoFrames: quality.totalVideoFrames,
      droppedVideoFrames: quality.droppedVideoFrames,
      audioDecodedBytes: audioDecodedByteCount(video),
      audioDecoded: hasPlayedAudio(video),
      seekedTo: video.currentTime,
      seekedFrameLuma,
    } satisfies WebmFilePlayback;
  } finally {
    video.pause();
    video.removeAttribute("src");
    video.load();
    video.remove();
    URL.revokeObjectURL(url);
  }
}

/**
 * Append `file` to a MediaSource SourceBuffer (Chrome's own WebM byte-stream
 * parser, stricter than the <video src> demuxer) and return the buffered range.
 */
export async function appendWebmToMediaSource(
  file: Uint8Array<ArrayBuffer>,
  mimeType: string,
  timeoutMs = 15_000,
) {
  const mediaSource = new MediaSource();
  const video = document.createElement("video");
  const url = URL.createObjectURL(mediaSource);
  video.src = url;
  try {
    await new Promise<void>((resolve) =>
      mediaSource.addEventListener("sourceopen", () => resolve(), {
        once: true,
      }),
    );
    const sourceBuffer = mediaSource.addSourceBuffer(mimeType);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("SourceBuffer append timed out")),
        timeoutMs,
      );
      sourceBuffer.addEventListener(
        "updateend",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      sourceBuffer.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(new Error("SourceBuffer append failed"));
        },
        { once: true },
      );
      sourceBuffer.appendBuffer(file);
    });
    const buffered = sourceBuffer.buffered;
    return {
      readyState: mediaSource.readyState,
      ranges: Array.from({ length: buffered.length }, (_, i) => ({
        start: buffered.start(i),
        end: buffered.end(i),
      })),
    };
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}

export type OggFileSummary = {
  pageCount: number;
  /** Header type flags of the first / last page (0x02 BOS, 0x04 EOS). */
  firstHeaderType: number;
  lastHeaderType: number;
  /** Every page starts with "OggS" and uses the same serial number. */
  wellFormed: boolean;
  /** Page sequence numbers are 0, 1, 2, ... */
  sequential: boolean;
  /** Granule positions of audio pages never decrease. */
  granuleMonotonic: boolean;
  lastGranule: number;
  opusHead: { channels: number; preSkip: number; sampleRate: number } | null;
  opusTags: boolean;
};

/**
 * Walk the Ogg pages of `file` (RFC 3533 / RFC 7845) without decoding audio,
 * independent of the werift writer under test.
 */
export function summarizeOggFile(file: Uint8Array): OggFileSummary {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const pages: {
    headerType: number;
    granule: number;
    serial: number;
    sequence: number;
    body: Uint8Array;
  }[] = [];
  let wellFormed = true;
  for (let offset = 0; offset < file.byteLength; ) {
    const magic = String.fromCharCode(...file.subarray(offset, offset + 4));
    if (magic !== "OggS" || offset + 27 > file.byteLength) {
      wellFormed = false;
      break;
    }
    const segments = file[offset + 26];
    let size = 0;
    for (let i = 0; i < segments; i++) size += file[offset + 27 + i];
    const bodyStart = offset + 27 + segments;
    pages.push({
      headerType: file[offset + 5],
      granule: Number(view.getBigInt64(offset + 6, true)),
      serial: view.getUint32(offset + 14, true),
      sequence: view.getUint32(offset + 18, true),
      body: file.subarray(bodyStart, bodyStart + size),
    });
    offset = bodyStart + size;
  }
  const text = (bytes: Uint8Array) =>
    String.fromCharCode(...bytes.subarray(0, 8));
  const head = pages[0]?.body;
  const audioPages = pages.slice(2).filter((p) => p.granule >= 0);
  return {
    pageCount: pages.length,
    firstHeaderType: pages[0]?.headerType ?? -1,
    lastHeaderType: pages.at(-1)?.headerType ?? -1,
    wellFormed: wellFormed && pages.every((p) => p.serial === pages[0].serial),
    sequential: pages.every((p, i) => p.sequence === i),
    granuleMonotonic: audioPages.every(
      (p, i) => i === 0 || p.granule >= audioPages[i - 1].granule,
    ),
    lastGranule: pages.at(-1)?.granule ?? -1,
    opusHead:
      head && text(head) === "OpusHead"
        ? {
            channels: head[9],
            preSkip: head[10] | (head[11] << 8),
            sampleRate: new DataView(head.buffer, head.byteOffset).getUint32(
              12,
              true,
            ),
          }
        : null,
    opusTags: pages[1] ? text(pages[1].body) === "OpusTags" : false,
  };
}

export type AudioFilePlayback = {
  duration: number;
  /** currentTime when `ended` fired. */
  endedAt: number;
  /** Chrome-only `webkitAudioDecodedByteCount` (undefined in other browsers). */
  audioDecodedBytes?: number;
  /** The element decoded audio (undefined: no counter): {@link hasPlayedAudio}. */
  audioDecoded?: boolean;
  /** Seek to the middle of the file completed. */
  seekedTo: number;
};

/**
 * Play `file` as a Blob of `mimeType` in a muted <audio> from start to
 * `ended`, then seek to the middle.
 */
export async function playAudioFile(
  file: Uint8Array<ArrayBuffer>,
  mimeType: string,
  timeoutMs = 30_000,
) {
  const url = URL.createObjectURL(new Blob([file], { type: mimeType }));
  const audio = document.createElement("audio");
  audio.muted = true;
  audio.preload = "auto";
  document.body.appendChild(audio);
  const waitEvent = (name: string) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`audio "${name}" timed out`)),
        timeoutMs,
      );
      audio.addEventListener(
        name,
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      audio.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(
            new Error(
              `audio error ${audio.error?.code}: ${audio.error?.message}`,
            ),
          );
        },
        { once: true },
      );
    });

  try {
    const loaded = waitEvent("loadedmetadata");
    audio.src = url;
    await loaded;

    const ended = waitEvent("ended");
    await audio.play();
    await ended;
    const endedAt = audio.currentTime;

    const seeked = waitEvent("seeked");
    audio.currentTime = audio.duration / 2;
    await seeked;

    return {
      duration: audio.duration,
      endedAt,
      audioDecodedBytes: audioDecodedByteCount(audio),
      audioDecoded: hasPlayedAudio(audio),
      seekedTo: audio.currentTime,
    } satisfies AudioFilePlayback;
  } finally {
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    audio.remove();
    URL.revokeObjectURL(url);
  }
}

export type DecodedAudio = {
  sampleRate: number;
  numberOfChannels: number;
  /** Decoded frames per channel. */
  length: number;
  duration: number;
  /** Largest absolute sample value over all channels. */
  peak: number;
};

/**
 * Decode the whole `file` with Web Audio `decodeAudioData`, a decoder path
 * independent of the <audio> element.
 */
export async function decodeAudioFile(
  file: Uint8Array<ArrayBuffer>,
): Promise<DecodedAudio> {
  const context = new OfflineAudioContext(1, 1, 48_000);
  const buffer = await context.decodeAudioData(file.slice().buffer);
  let peak = 0;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < data.length; i++) {
      const value = Math.abs(data[i]);
      if (value > peak) peak = value;
    }
  }
  return {
    sampleRate: buffer.sampleRate,
    numberOfChannels: buffer.numberOfChannels,
    length: buffer.length,
    duration: buffer.duration,
    peak,
  };
}

/** The addresses and types of the candidate pair the browser selected. */
export type SelectedCandidatePairAddresses = {
  localAddress?: string;
  localPort?: number;
  localCandidateType?: string;
  remoteAddress?: string;
  remotePort?: number;
  remoteCandidateType?: string;
};

export async function getSelectedCandidatePairAddresses(
  connection: RTCPeerConnection,
): Promise<SelectedCandidatePairAddresses> {
  const stats = await connection.getStats();
  const statsMap = stats as unknown as Map<string, RTCStats>;
  const pair = findSelectedCandidatePair(stats) as
    | (RTCStats & { localCandidateId?: string; remoteCandidateId?: string })
    | undefined;
  if (!pair) return {};
  const local = pair.localCandidateId
    ? (statsMap.get(pair.localCandidateId) as
        | (RTCStats & { address?: string; port?: number })
        | undefined)
    : undefined;
  const remote = pair.remoteCandidateId
    ? (statsMap.get(pair.remoteCandidateId) as
        | (RTCStats & { address?: string; port?: number })
        | undefined)
    : undefined;
  return {
    localAddress: local?.address,
    localPort: local?.port,
    localCandidateType: readStatString(local, "candidateType"),
    remoteAddress: remote?.address,
    remotePort: remote?.port,
    remoteCandidateType: readStatString(remote, "candidateType"),
  };
}

/**
 * Add `renomination` to every `a=ice-options` line of a local description
 * before `setLocalDescription`: Chrome has no API for it
 * (`RTCConfiguration.enable_ice_renomination` is not exposed), but it takes
 * the option from the description it applies.
 */
export function advertiseRenomination(sdp: string) {
  return sdp.replace(/^a=ice-options:(.*)$/gm, (line, options: string) =>
    options.split(/\s+/).includes("renomination")
      ? line
      : `a=ice-options:${options} renomination`,
  );
}

/**
 * Remove the non-relay candidates (and end-of-candidates) from a remote
 * description; returns the description and the removed candidate strings,
 * to signal later with `addIceCandidate`.
 */
export function holdBackNonRelayCandidates(sdp: string) {
  const held: string[] = [];
  const lines = sdp.split("\r\n").filter((line) => {
    if (line === "a=end-of-candidates") return false;
    if (!line.startsWith("a=candidate:")) return true;
    if (line.includes(" typ relay")) return true;
    held.push(line.slice("a=".length));
    return false;
  });
  return { sdp: lines.join("\r\n"), held };
}
/**
 * Arrange: Node (werift) offers a data channel on `label`; Chrome answers
 * (after `transformAnswer`, e.g. to corrupt its fingerprint) and resolves
 * once the answer is applied on both sides.
 */
export async function answerServerDataChannelOffer(
  label: string,
  transformAnswer: (sdp: string) => string = (sdp) => sdp,
) {
  await ensurePeerConnected();
  const pc = new RTCPeerConnection({
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
  });
  pc.onicecandidate = ({ candidate }) => {
    peer
      .request(label, { type: "candidate", payload: candidate })
      .catch(() => {});
  };
  const channel = new Promise<RTCDataChannel>((resolve) => {
    pc.ondatachannel = ({ channel }) => resolve(channel);
  });

  const offer = await peer.request(label, { type: "init" });
  await pc.setRemoteDescription(offer);
  await pc.setLocalDescription(await pc.createAnswer());
  await peer.request(label, {
    type: "answer",
    payload: {
      type: "answer",
      sdp: transformAnswer(pc.localDescription!.sdp),
    },
  });
  return { pc, channel };
}

/** Resolve once `condition` holds, checked on every `event` of `target`. */
export function waitForEventCondition(
  target: EventTarget,
  event: string,
  condition: () => boolean,
  timeoutMs = 10_000,
) {
  if (condition()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      target.removeEventListener(event, check);
      reject(new Error(`condition not met after ${event} (${timeoutMs}ms)`));
    }, timeoutMs);
    const check = () => {
      if (!condition()) return;
      clearTimeout(timer);
      target.removeEventListener(event, check);
      resolve();
    };
    target.addEventListener(event, check);
  });
}

/** werift-side DTLS state the `dtls_datachannel_*` handlers report (`type: "stats"`). */
export type WeriftDtlsStats = {
  tlsVersion?: string;
  dtlsCipher?: string;
  tlsGroup?: string;
  dtlsRole?: string;
};

/**
 * Shared Arrange: a DataChannel between the browser and werift through the
 * `dtls_datachannel_offer` (browser offers, werift answers and is the DTLS
 * client) or `dtls_datachannel_answer` (werift offers and is the DTLS server)
 * handler; `init` goes to the handler's `init` payload (e.g.
 * `protocolVersions`). Resolves once the channel is open; the caller closes
 * `pc`.
 */
export async function openWeriftDtlsDataChannel(
  weriftRole: "client" | "server",
  init: Record<string, unknown>,
) {
  await ensurePeerConnected();
  const method =
    weriftRole === "client"
      ? "dtls_datachannel_offer"
      : "dtls_datachannel_answer";
  const pc = new RTCPeerConnection({
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
  });
  pc.onicecandidate = ({ candidate }) => {
    peer
      .request(method, { type: "candidate", payload: candidate })
      .catch(() => {});
  };
  let channel: RTCDataChannel;
  if (weriftRole === "client") {
    channel = pc.createDataChannel("dc");
    await pc.setLocalDescription(await pc.createOffer());
    const answer = await peer.request(method, {
      type: "init",
      payload: { ...init, description: pc.localDescription },
    });
    await pc.setRemoteDescription(answer.description);
  } else {
    const received = new Promise<RTCDataChannel>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("ondatachannel timeout")),
        20_000,
      );
      pc.ondatachannel = ({ channel }) => {
        clearTimeout(timer);
        resolve(channel);
      };
    });
    const offer = await peer.request(method, { type: "init", payload: init });
    await pc.setRemoteDescription(offer.description);
    await pc.setLocalDescription(await pc.createAnswer());
    peer
      .request(method, { type: "answer", payload: pc.localDescription })
      .catch(() => {});
    channel = await received;
  }
  await waitForDataChannelOpen(channel);
  return {
    pc,
    channel,
    weriftStats: () =>
      peer.request(method, { type: "stats" }) as Promise<WeriftDtlsStats>,
  };
}

/**
 * Shared Arrange: a video track from the browser that werift echoes back,
 * through the `dtls_media_offer` (browser offers, werift answers and is the
 * DTLS client) or `dtls_media_answer` (werift offers and is the DTLS server)
 * handler; `init` goes to the handler's `init` payload (e.g.
 * `protocolVersions`, `cipherSuites`). Resolves once the echoed video plays
 * in the browser; the caller closes `pc`.
 */
export async function openWeriftDtlsMedia(
  weriftRole: "client" | "server",
  init: Record<string, unknown>,
) {
  await ensurePeerConnected();
  const method =
    weriftRole === "client" ? "dtls_media_offer" : "dtls_media_answer";
  const pc = new RTCPeerConnection({
    iceServers: [{ urls: "stun:stun.l.google.com:19302" }],
  });
  const played = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("echoed video timeout")),
      30_000,
    );
    pc.ontrack = ({ track }) => {
      waitVideoPlay(track).then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    };
  });
  const [track] = (
    await navigator.mediaDevices.getUserMedia({ video: true })
  ).getTracks();
  pc.addTrack(track);
  pc.onicecandidate = ({ candidate }) => {
    peer
      .request(method, { type: "candidate", payload: candidate })
      .catch(() => {});
  };
  if (weriftRole === "client") {
    await pc.setLocalDescription(await pc.createOffer());
    const answer = await peer.request(method, {
      type: "init",
      payload: { ...init, description: pc.localDescription },
    });
    await pc.setRemoteDescription(answer.description);
  } else {
    const offer = await peer.request(method, { type: "init", payload: init });
    await pc.setRemoteDescription(offer.description);
    await pc.setLocalDescription(await pc.createAnswer());
    peer
      .request(method, { type: "answer", payload: pc.localDescription })
      .catch(() => {});
  }
  try {
    await played;
  } catch (error) {
    pc.close();
    throw error;
  }
  return {
    pc,
    weriftStats: () =>
      peer.request(method, { type: "stats" }) as Promise<
        WeriftDtlsStats & { rtpPacketsReceived: number }
      >,
  };
}

/**
 * `dtlsCipher` of the browser's transport stats, or undefined when the
 * browser does not report it (Firefox has no RTCTransportStats).
 */
export async function browserDtlsCipher(pc: RTCPeerConnection) {
  const stats = await pc.getStats();
  for (const report of (stats as unknown as Map<string, RTCStats>).values()) {
    const record = report as RTCStats & { dtlsCipher?: unknown };
    if (record.type === "transport" && typeof record.dtlsCipher === "string") {
      return record.dtlsCipher;
    }
  }
  return undefined;
}

/**
 * werift `PeerConfig.dtls.cipherSuites` restricted to ChaCha20-Poly1305
 * (RFC 7905: 0xCCA9 ECDSA, 0xCCA8 RSA), so the browser negotiates it in
 * either DTLS role, and the suite expected for each werift role: the
 * browsers' certificates are ECDSA, the e2e server's RSA or ECDSA
 * (`DtlsKeysContext`, chosen at random).
 */
export const dtls12ChaChaOnly = {
  cipherSuites: [0xcca9, 0xcca8],
  expected: {
    client: /^TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256$/,
    server: /^TLS_ECDHE_(ECDSA|RSA)_WITH_CHACHA20_POLY1305_SHA256$/,
  },
} as const;
