/**
 * DTLS version helper for Epic 2 parameterized E2E.
 *
 * How to confirm the running Chromium:
 *   - Playwright: `npx playwright --version` and the Chromium revision
 *     printed by `playwright.chromium.executablePath()`
 *   - Override only: `DTLS_CHROME_BIN` (system Chrome is not used)
 *
 * Chromium runs with its default DTLS policy (DTLS 1.3 max, DTLS 1.2
 * fallback); see chromiumLaunch.ts. Each case selects the negotiated version
 * through werift's advertised `protocolVersions`:
 *   ["1.2"]        → Chromium falls back to DTLS 1.2
 *   ["1.3"]        → DTLS 1.3
 *   ["1.3", "1.2"] → DTLS 1.3 (werift prefers 1.3)
 * The SPED cases add werift `sped: true`; Chromium's SPED stays off
 * (chromiumLaunch.ts), so werift falls back to direct DTLS: the same DTLS 1.3
 * flight with ["1.3"], the standard DTLS handshake with ["1.3", "1.2"].
 * werift's own 1.3 → 1.2 fallback against a 1.2-only peer is covered by the
 * packages/dtls and packages/webrtc tests, because Chromium can no longer be
 * capped to DTLS 1.2.
 *
 * Assert Chromium `getStats()` transport.tlsVersion:
 *   DTLS 1.2 → "FEFD"
 *   DTLS 1.3 → "FEFC"
 * werift transport.tlsVersion is human-readable "DTLS 1.2" / "DTLS 1.3".
 */
import { peer, sleep, waitVideoPlay } from "../fixture";

export {
  chromiumFieldTrialArgs,
  chromiumLaunchArgs,
  chromiumMediaArgs,
} from "./chromiumLaunch";

export type BrowserDtlsTestCase = {
  name: string;
  weriftVersions: readonly string[];
  /** werift `sped: true`; Chromium keeps SPED off, so werift falls back. */
  weriftSped?: boolean;
  expectedWeriftVersion: "DTLS 1.2" | "DTLS 1.3";
  expectedChromiumVersion: "FEFD" | "FEFC";
};

export const BROWSER_DTLS_CASES: BrowserDtlsTestCase[] = [
  {
    name: "DTLS 1.2 baseline",
    weriftVersions: ["1.2"],
    expectedWeriftVersion: "DTLS 1.2",
    expectedChromiumVersion: "FEFD",
  },
  {
    name: "DTLS 1.3 opt-in",
    weriftVersions: ["1.3"],
    expectedWeriftVersion: "DTLS 1.3",
    expectedChromiumVersion: "FEFC",
  },
  {
    name: "1.3 preferred",
    weriftVersions: ["1.3", "1.2"],
    expectedWeriftVersion: "DTLS 1.3",
    expectedChromiumVersion: "FEFC",
  },
  {
    // SPED probe ignored by Chromium → the same DTLS 1.3 flight goes direct
    name: "SPED + DTLS 1.3 against Chromium without SPED",
    weriftVersions: ["1.3"],
    weriftSped: true,
    expectedWeriftVersion: "DTLS 1.3",
    expectedChromiumVersion: "FEFC",
  },
  {
    // 1.2 offered too → werift switches to the standard DTLS handshake
    name: "SPED + 1.3 preferred against Chromium without SPED",
    weriftVersions: ["1.3", "1.2"],
    weriftSped: true,
    expectedWeriftVersion: "DTLS 1.3",
    expectedChromiumVersion: "FEFC",
  },
];

type WeriftKeyExchange = "classic" | "hybrid-preferred" | "hybrid-required";

export type BrowserHybridDtlsTestCase = BrowserDtlsTestCase & {
  /** werift `PeerConfig.dtls.keyExchange`. */
  weriftKeyExchange: WeriftKeyExchange;
  /** werift `PeerConfig.dtls.hybridKeyShares` (omitted = "auto"). */
  weriftHybridKeyShares?: "auto" | "hybrid-and-x25519";
  /** werift `getStats()` transport `warpTlsGroup`. */
  expectedWeriftGroup: "X25519MLKEM768" | "x25519";
};

/**
 * X25519MLKEM768 (0x11EC) against Chromium. Chromium 149+ offers the hybrid
 * group first in WebRTC DTLS 1.3 by default (Blink feature `WebRtcPqcForDtls`,
 * see packages/dtls/tests/e2e/boringssl/README.md) and sends a hybrid share
 * plus an X25519 share, so no launch flag is needed. Chromium's getStats()
 * has no key exchange group field; werift's `warpTlsGroup` is the check.
 */
export const BROWSER_HYBRID_DTLS_CASES: BrowserHybridDtlsTestCase[] = [
  {
    // デフォルト (classic) は Chromium が hybrid を出しても従来どおり X25519
    name: "classic DTLS 1.3 keeps X25519",
    weriftVersions: ["1.3"],
    weriftKeyExchange: "classic",
    expectedWeriftVersion: "DTLS 1.3",
    expectedChromiumVersion: "FEFC",
    expectedWeriftGroup: "x25519",
  },
  {
    name: "hybrid-preferred DTLS 1.3",
    weriftVersions: ["1.3"],
    weriftKeyExchange: "hybrid-preferred",
    expectedWeriftVersion: "DTLS 1.3",
    expectedChromiumVersion: "FEFC",
    expectedWeriftGroup: "X25519MLKEM768",
  },
  {
    name: "hybrid-required DTLS 1.3",
    weriftVersions: ["1.3"],
    weriftKeyExchange: "hybrid-required",
    expectedWeriftVersion: "DTLS 1.3",
    expectedChromiumVersion: "FEFC",
    expectedWeriftGroup: "X25519MLKEM768",
  },
  {
    // werift client は SPED なしでも 2 share の CH1 を送る（Chromium は HRR なしで hybrid を選ぶ）。
    // werift server の方向では指定は使われない
    name: "hybrid-preferred DTLS 1.3, hybridKeyShares hybrid-and-x25519",
    weriftVersions: ["1.3"],
    weriftKeyExchange: "hybrid-preferred",
    weriftHybridKeyShares: "hybrid-and-x25519",
    expectedWeriftVersion: "DTLS 1.3",
    expectedChromiumVersion: "FEFC",
    expectedWeriftGroup: "X25519MLKEM768",
  },
  {
    // dual-stack ClientHello (werift client) / dual server (werift server)
    name: "hybrid-preferred 1.3 preferred",
    weriftVersions: ["1.3", "1.2"],
    weriftKeyExchange: "hybrid-preferred",
    expectedWeriftVersion: "DTLS 1.3",
    expectedChromiumVersion: "FEFC",
    expectedWeriftGroup: "X25519MLKEM768",
  },
];

export type WeriftDtlsDiagnostics = {
  connectionState: string;
  dtlsState?: string;
  dtlsRole?: string;
  tlsVersion?: string;
  dtlsCipher?: string;
  /** Negotiated key exchange group (werift RTCTransportStats warpTlsGroup). */
  tlsGroup?: string;
  srtpCipher?: string;
  lastError?: { name: string; message: string; code?: string };
  rtpPacketsReceived: number;
  rtcpPacketsReceived: number;
  /** WARP sendBeforeNomination: werift sent on a valid pair before nomination. */
  warpPreNominationSendUsed?: boolean;
  /** werift SPED runtime state / DTLS carrier (RTCTransportStats). */
  warpSpedState?: string;
  warpCarrier?: string;
  /** werift's ICE agent has a nominated (selected) pair. */
  iceNominated?: boolean;
};

/**
 * The description advertises SPED in `a=ice-options`: `sped` (werift, Pion,
 * Chromium 156) or Chromium's `googspedv1` / older `goog-sped-v1`. Chromium
 * keeps its SPED only when the offer has it.
 */
export function hasSpedOption(sdp: string | undefined) {
  return /^a=ice-options:(.* )?(sped|googspedv1|goog-sped-v1)( |$)/m.test(
    sdp ?? "",
  );
}

export type ChromiumDtlsStats = {
  tlsVersion?: string;
  dtlsCipher?: string;
  dtlsState?: string;
  inboundRtpPackets: number;
  remoteInboundRtp: boolean;
};

export function normalizeChromiumTlsVersion(value?: string) {
  if (!value) {
    return;
  }
  return value.replace(/^0x/i, "").toUpperCase();
}

export async function getChromiumDtlsStats(
  pc: RTCPeerConnection,
): Promise<ChromiumDtlsStats> {
  const stats = await pc.getStats();
  let tlsVersion: string | undefined;
  let dtlsCipher: string | undefined;
  let dtlsState: string | undefined;
  let inboundRtpPackets = 0;
  let remoteInboundRtp = false;

  stats.forEach((report) => {
    const record = report as Record<string, unknown>;
    if (report.type === "transport") {
      tlsVersion = normalizeChromiumTlsVersion(
        typeof record.tlsVersion === "string" ? record.tlsVersion : undefined,
      );
      dtlsCipher =
        typeof record.dtlsCipher === "string" ? record.dtlsCipher : undefined;
      dtlsState =
        typeof record.dtlsState === "string" ? record.dtlsState : undefined;
    }
    if (report.type === "inbound-rtp") {
      inboundRtpPackets += Number(record.packetsReceived ?? 0);
    }
    if (report.type === "remote-inbound-rtp") {
      remoteInboundRtp = true;
    }
  });

  return {
    tlsVersion,
    dtlsCipher,
    dtlsState,
    inboundRtpPackets,
    remoteInboundRtp,
  };
}

export async function ensureDtlsPeer() {
  if (!peer.connected) {
    await new Promise<void>((resolve) => peer.on("open", resolve));
  }
  await sleep(100);
}

export async function requestWeriftStats(method: string) {
  return (await peer.request(method, {
    type: "stats",
  })) as WeriftDtlsDiagnostics;
}

export async function waitForRtcpPath(
  pc: RTCPeerConnection,
  method: string,
  timeoutMs = 10_000,
) {
  const started = Date.now();
  for (;;) {
    const chromium = await getChromiumDtlsStats(pc);
    const werift = await requestWeriftStats(method);
    if (werift.rtcpPacketsReceived > 0 || chromium.remoteInboundRtp) {
      return { chromium, werift };
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(
        `RTCP path not observed weriftRtcp=${werift.rtcpPacketsReceived} remoteInbound=${chromium.remoteInboundRtp}`,
      );
    }
    await sleep(200);
  }
}

export async function assertNegotiatedVersions(
  pc: RTCPeerConnection,
  method: string,
  testCase: BrowserDtlsTestCase,
) {
  const chromium = await getChromiumDtlsStats(pc);
  const werift = await requestWeriftStats(method);

  expect(chromium.tlsVersion, `chromium tlsVersion for ${testCase.name}`).toBe(
    testCase.expectedChromiumVersion,
  );
  expect(werift.tlsVersion, `werift tlsVersion for ${testCase.name}`).toBe(
    testCase.expectedWeriftVersion,
  );
  if (testCase.expectedWeriftVersion === "DTLS 1.3") {
    expect(werift.dtlsCipher).toBe("TLS_AES_128_GCM_SHA256");
  }
  if (testCase.expectedWeriftVersion === "DTLS 1.2") {
    // Assert: werift は ChaCha20-Poly1305 も提示するが、Chromium（client の提示順で選ぶ）
    // との DTLS 1.2 は両端とも AES-128-GCM（werift の提示順・server の優先順位）
    expect(werift.dtlsCipher, `werift dtlsCipher for ${testCase.name}`).toMatch(
      /^TLS_ECDHE_(ECDSA|RSA)_WITH_AES_128_GCM_SHA256$/,
    );
    expect(
      chromium.dtlsCipher,
      `chromium dtlsCipher for ${testCase.name}`,
    ).toBe(werift.dtlsCipher);
  }
  if ("expectedWeriftGroup" in testCase) {
    expect(werift.tlsGroup, `werift tlsGroup for ${testCase.name}`).toBe(
      (testCase as BrowserHybridDtlsTestCase).expectedWeriftGroup,
    );
  }
  return { chromium, werift };
}

export function waitForChannelOpen(
  channel: RTCDataChannel,
  timeoutMs = 30_000,
) {
  if (channel.readyState === "open") {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`data channel did not open: ${channel.readyState}`));
    }, timeoutMs);
    channel.addEventListener(
      "open",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

export async function pingPong(channel: RTCDataChannel) {
  const reply = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("pong timeout")), 20_000);
    channel.addEventListener(
      "message",
      (event) => {
        clearTimeout(timer);
        resolve(String(event.data));
      },
      { once: true },
    );
  });
  channel.send("ping");
  expect(await reply).toBe("pingpong");
}

export { peer, waitVideoPlay };
