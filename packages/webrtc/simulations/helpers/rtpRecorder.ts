import type { MediaStreamTrack, RTCRtpSender } from "../../src";
import { BottleneckLink, type BottleneckOptions } from "./bottleneckLink";

/** 送信側が書いた RTP 1 個の記録。media と rtx は payload 中の通し番号で対応づく。 */
export type RtpRecord = {
  /** `writeRtp` に渡した payload の `tagOffset` から 4 byte の通し番号。 */
  index: number;
  kind: "media" | "rtx";
  /** DTLS に書いた時刻 (`performance.now()`)。 */
  writtenAtMs: number;
  /** RTP ヘッダ + ペイロード。 */
  bytes: number;
  /** リンクを通り終えた時刻。失われた、または配送中なら undefined。 */
  deliveredAtMs?: number;
  lost?: "overflow" | "lost";
};

/**
 * 送信側の RTP 書き込みと、リンクでの結末を記録する。
 * `createLink` でリンクを作り、接続後に `attach` で sender の書き込みを見る。
 */
export function createRtpRecorder(tagOffset = 0) {
  const records: RtpRecord[] = [];
  // SRTP 後もヘッダは平文なので、SSRC と seq で記録を引ける
  const inFlight = new Map<string, RtpRecord>();
  return {
    records,
    createLink: (options: Partial<BottleneckOptions>) =>
      new BottleneckLink({
        ...options,
        onOutcome: (direction, data, outcome) => {
          if (direction !== "a2b" || data.length < 12) return;
          const key = `${data.readUInt32BE(8)}:${data.readUInt16BE(2)}`;
          const record = inFlight.get(key);
          if (!record) return;
          inFlight.delete(key);
          if (outcome === "delivered") record.deliveredAtMs = performance.now();
          else record.lost = outcome;
        },
      }),
    attach: (sender: RTCRtpSender) => {
      const dtls = sender.dtlsTransport;
      const write = dtls.sendRtpWithMeta.bind(dtls);
      dtls.sendRtpWithMeta = (payload, header) => {
        const kind = header.ssrc === sender.ssrc ? "media" : "rtx";
        // RTX は payload の先頭に元の seq (2 byte) が付く
        const offset = tagOffset + (kind === "media" ? 0 : 2);
        if (!header.padding && payload.length >= offset + 4) {
          const record: RtpRecord = {
            index: payload.readUInt32BE(offset),
            kind,
            writtenAtMs: performance.now(),
            bytes: header.serializeSize + payload.length,
          };
          records.push(record);
          inFlight.set(`${header.ssrc}:${header.sequenceNumber}`, record);
        }
        return write(payload, header);
      };
    },
  };
}

/** 1 フレームのパケット (通し番号 `first`..`end - 1`)。 */
export type SentFrame = {
  atMs: number;
  first: number;
  end: number;
  gop: number;
};

/** キーフレームを混ぜない送信元で、復号の依存が切れるとみなす間隔。 */
const GOP_MS = 2000;

type Packets = {
  createPacket: (header: {
    sequenceNumber: number;
    timestamp: number;
    marker: boolean;
    payload: Buffer;
  }) => Parameters<MediaStreamTrack["writeRtp"]>[0];
};

/**
 * 30 fps の映像を模した送信元。フレームごとに、目標レートに見合う数の
 * パケットをまとめて `writeRtp` する。payload は `prefix` + 4 byte の通し番号 +
 * 埋め草。`keyFrame` を渡すと、`everyMs` ごとに `bytes` の大きいフレームを混ぜ、
 * その分だけ他のフレームを小さくする (平均は目標レートのまま)。
 * @returns `writtenAtMs[index]` は `writeRtp` を呼んだ時刻、`frames` はパケットを
 * 持つフレーム (`gop` は復号の依存が続く範囲の番号)。
 */
export function startFrameSource(
  track: MediaStreamTrack,
  getTargetBps: () => number,
  {
    createPacket,
    payloadBytes = 1000,
    fps = 30,
    prefix = Buffer.alloc(0),
    keyFrame,
  }: Packets & {
    payloadBytes?: number;
    fps?: number;
    prefix?: Buffer;
    keyFrame?: { everyMs: number; bytes: number };
  },
) {
  const writtenAtMs: number[] = [];
  const frames: SentFrame[] = [];
  const startedAtMs = performance.now();
  let gop = 0;
  let credit = 0;
  let last = performance.now();
  let frame = 0;
  let nextKeyFrameMs = last;
  const keyFrameBps = keyFrame ? (keyFrame.bytes * 8000) / keyFrame.everyMs : 0;
  const timer = setInterval(() => {
    const now = performance.now();
    credit += ((now - last) / 8000) * Math.max(0, getTargetBps() - keyFrameBps);
    last = now;
    if (!keyFrame) gop = Math.floor((now - startedAtMs) / GOP_MS);
    if (keyFrame && now >= nextKeyFrameMs) {
      gop++;
      credit += keyFrame.bytes;
      nextKeyFrameMs += keyFrame.everyMs;
    }
    frame++;
    const first = writtenAtMs.length;
    while (credit >= payloadBytes) {
      credit -= payloadBytes;
      const index = writtenAtMs.length;
      const payload = Buffer.alloc(payloadBytes, 0x5a);
      prefix.copy(payload);
      payload.writeUInt32BE(index, prefix.length);
      writtenAtMs.push(now);
      track.writeRtp(
        createPacket({
          sequenceNumber: index & 0xffff,
          timestamp: ((frame * 90000) / fps) >>> 0,
          marker: credit < payloadBytes,
          payload,
        }),
      );
    }
    const end = writtenAtMs.length;
    if (end > first) frames.push({ atMs: now, first, end, gop });
  }, 1000 / fps);
  return { stop: () => clearInterval(timer), writtenAtMs, frames };
}

const percentile = (values: number[], p: number) => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
};

/**
 * 計測区間 (`fromMs`..`toMs`、通し番号 `firstIndex` 以降) の指標。
 * - 再送バイト数と、全送信 (media + 再送) に占める割合
 * - `writeRtp` から DTLS 書き込みまでの遅延
 * - 経路で失われた media のうち、再送がリンクを通った数 (`deadlineMs` 以内 / 全体)
 * - 期限内に復号できるフレームの割合。フレームは、同じ `gop` のそれ以前の全
 *   パケットが届いたときに復号できるとみなす (デコーダやジッタバッファは動かさない)
 */
export function summarizeRtp(
  records: RtpRecord[],
  source: { writtenAtMs: number[]; frames: SentFrame[] },
  {
    fromMs,
    toMs,
    firstIndex,
    deadlineMs,
  }: { fromMs: number; toMs: number; firstIndex: number; deadlineMs: number },
) {
  const bytesOf = (list: RtpRecord[]) =>
    list.reduce((sum, r) => sum + r.bytes, 0);
  const inWindow = (r: RtpRecord) =>
    r.writtenAtMs >= fromMs && r.writtenAtMs < toMs;
  const media = records.filter(
    (r) => r.kind === "media" && r.index >= firstIndex,
  );
  const deliveredRtx = new Map<number, number>();
  for (const r of records) {
    if (r.kind !== "rtx" || r.deliveredAtMs === undefined) continue;
    deliveredRtx.set(
      r.index,
      Math.min(deliveredRtx.get(r.index) ?? Infinity, r.deliveredAtMs),
    );
  }
  // 通し番号 → 受信側に最初に届いた時刻 (media と再送の早い方)
  const arrivedAt = new Map(deliveredRtx);
  for (const r of records) {
    if (r.kind !== "media" || r.deliveredAtMs === undefined) continue;
    arrivedAt.set(
      r.index,
      Math.min(arrivedAt.get(r.index) ?? Infinity, r.deliveredAtMs),
    );
  }
  let gop: number | undefined;
  let decodableAt = 0;
  const frameDelays: number[] = [];
  for (const frame of source.frames) {
    if (frame.gop !== gop) decodableAt = 0;
    gop = frame.gop;
    for (let index = frame.first; index < frame.end; index++) {
      decodableAt = Math.max(decodableAt, arrivedAt.get(index) ?? Infinity);
    }
    if (frame.first >= firstIndex) frameDelays.push(decodableAt - frame.atMs);
  }
  const framesWithin = (ms: number) =>
    frameDelays.filter((delay) => delay <= ms).length /
    Math.max(1, frameDelays.length);
  const lost = media.filter((r) => r.lost);
  const recoveredWithin = (ms: number) =>
    lost.filter(
      (r) => (deliveredRtx.get(r.index) ?? Infinity) - r.writtenAtMs <= ms,
    ).length;
  const rtxBytes = bytesOf(
    records.filter((r) => r.kind === "rtx" && inWindow(r)),
  );
  const mediaBytes = bytesOf(media.filter(inWindow));
  const delays = media.map((r) => r.writtenAtMs - source.writtenAtMs[r.index]);
  return {
    rtxBytes,
    rtxShare: rtxBytes / Math.max(1, rtxBytes + mediaBytes),
    delayP50: percentile(delays, 0.5),
    delayP95: percentile(delays, 0.95),
    delayMax: percentile(delays, 1),
    lost: lost.length,
    recoveredInTime: recoveredWithin(deadlineMs),
    recovered: recoveredWithin(Number.MAX_VALUE),
    framesIn200Ms: framesWithin(200),
    framesInTime: framesWithin(deadlineMs),
    framesIn1000Ms: framesWithin(1000),
    mediaNotSent: source.writtenAtMs.length - firstIndex - media.length,
  };
}
