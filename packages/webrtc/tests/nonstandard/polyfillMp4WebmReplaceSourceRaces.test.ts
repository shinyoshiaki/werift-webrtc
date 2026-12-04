// createMp4WebmRegister().replaceSource が他の操作と重なったときの行列テスト。
// 割り込み (abort / 後続の呼び出し (成功・失敗) / 最後のトラックの停止 / 同じ kind の取得 /
// 新しい kind の取得 / register.stop) × 割り込み点 (stream 読み込み中 / ソースを
// 開いている間 / 切り替え時) の全マスで、次の共通の期待値を確かめる:
// - replaceSource は表の結果で settle する (reject は表のエラー型)。
// - settle 後、live なトラックはすべて 1 秒以内に RTP を受け取る。
// - 映像トラックが送るのは表のソースで、register の kinds にある kind を新たに
//   取得すると、同じソースの RTP が届く (register の状態 = エンジンの再生内容)。
// 「確定の直前」はソースを開き終えた直後の同期処理で、外から割り込めないため、
// 「開いている間」のマスがその窓を代表する。「切り替え時」はエンジンが旧 run を
// 止め始めた瞬間 (halt) か新 run を launch した瞬間の早い方で割り込む。今の
// エンジンは確定と同じ同期処理で launch するので「確定の直後」になり、確定前に
// 旧 run を halt するエンジンなら、その halt と確定の間の窓を突く。
import { readFile } from "fs/promises";
import type { MediaStreamTrack } from "../../src";
import type { Mp4WebmRegister } from "../../src/polyfill";
import { createHangingNodeStream } from "./polyfillTestUtils";
import {
  captureTrackRtp,
  type RecordedMedia,
  recordWeriftWebm,
  sleep,
  splitFrames,
  vp8FrameInfo,
} from "./remoteMediaPlayerTestUtils";
import {
  arrangeMp4WebmRegister,
  holdNextInputOpen,
  interruptAtNextSwitch,
  waitUntil,
} from "./userMediaTestUtils";

type Point = "read" | "open" | "switch";
type Interruption =
  | "abort"
  | "newerCall"
  | "newerCallFails"
  | "lastTrackStop"
  | "sameKindGetUserMedia"
  | "newKindGetUserMedia"
  | "registerStop";

interface Expectation {
  /** Outcome of the interrupted replaceSource call. */
  replace: "resolve" | "AbortError";
  /** Recording tag the video tracks send afterwards; undefined = register stopped (then reused). */
  tag?: 1 | 2 | 3;
  /** Outcome of the interruption itself, when it is an operation. */
  interruption?: "resolve" | "NotFoundError" | "NotReadableError";
}

// 録画 A (tag 1) を再生中に録画 B (tag 2) へ差し替える。後続の呼び出しは録画 C (tag 3)。
const table: Record<Interruption, Record<Point, Expectation>> = {
  abort: {
    read: { replace: "AbortError", tag: 1 },
    open: { replace: "AbortError", tag: 1 },
    // 確定した後の abort は無視して resolve する。
    switch: { replace: "resolve", tag: 2 },
  },
  newerCall: {
    read: { replace: "AbortError", tag: 3, interruption: "resolve" },
    open: { replace: "AbortError", tag: 3, interruption: "resolve" },
    switch: { replace: "resolve", tag: 3, interruption: "resolve" },
  },
  // 後続の呼び出しが読めないソースで失敗しても、それまで再生していたソースが続く。
  newerCallFails: {
    read: { replace: "AbortError", tag: 1, interruption: "NotReadableError" },
    open: { replace: "AbortError", tag: 1, interruption: "NotReadableError" },
    switch: { replace: "resolve", tag: 2, interruption: "NotReadableError" },
  },
  lastTrackStop: {
    // トラックが残っていなければ遅延差し替えになり、次の取得が B を開く。
    read: { replace: "resolve", tag: 2 },
    open: { replace: "resolve", tag: 2 },
    switch: { replace: "resolve", tag: 2 },
  },
  sameKindGetUserMedia: {
    read: { replace: "resolve", tag: 2, interruption: "resolve" },
    open: { replace: "resolve", tag: 2, interruption: "resolve" },
    switch: { replace: "resolve", tag: 2, interruption: "resolve" },
  },
  newKindGetUserMedia: {
    read: { replace: "resolve", tag: 2, interruption: "resolve" },
    open: { replace: "resolve", tag: 2, interruption: "resolve" },
    // 確定時に live でなかった kind は register から外れる (TSDoc の契約)。
    switch: { replace: "resolve", tag: 2, interruption: "NotFoundError" },
  },
  registerStop: {
    read: { replace: "AbortError" },
    open: { replace: "AbortError" },
    switch: { replace: "resolve" },
  },
};

const cells = (Object.keys(table) as Interruption[]).flatMap((interruption) =>
  (["read", "open", "switch"] as Point[]).map(
    (point) => [interruption, point, table[interruption][point]] as const,
  ),
);

describe("werift/polyfill createMp4WebmRegister().replaceSource races (interruption × point)", () => {
  const recordings: RecordedMedia[] = [];
  let a: RecordedMedia;
  let b: RecordedMedia;
  let c: RecordedMedia;
  beforeAll(async () => {
    a = await recordWeriftWebm({ tag: 1, seconds: 2 });
    b = await recordWeriftWebm({ tag: 2, seconds: 2 });
    c = await recordWeriftWebm({ tag: 3, seconds: 2 });
    recordings.push(a, b, c);
  });
  afterAll(async () => {
    await Promise.all(recordings.map((media) => media.cleanup()));
  });

  test.each(cells)(
    "%s while %s: settles as expected, live tracks get RTP and the register serves what the engine plays",
    async (interruption, point, expected) => {
      // Arrange: 録画 A の映像だけを取得して再生中にする。
      const { register, acquire, cleanup } = arrangeMp4WebmRegister({
        path: a.path,
        loop: true,
      });
      const tracks: MediaStreamTrack[] = [];
      const take = async (constraints: {
        audio?: boolean;
        video?: boolean;
      }) => {
        const taken = await acquire(constraints);
        for (const track of [taken.audio, taken.video]) {
          if (track) {
            tracks.push(track);
          }
        }
        return taken;
      };
      const { video } = await take({ video: true });
      const controller = new AbortController();
      let interruptionResult: Promise<unknown> | undefined;
      const interrupt = () => {
        interruptionResult = runInterruption(interruption, {
          register,
          take,
          video: video!,
          controller,
          newer: c.path,
        });
      };
      const bBuffer = await readFile(b.path);
      const hold = point === "open" ? holdNextInputOpen() : undefined;
      const hook =
        point === "switch" ? interruptAtNextSwitch(interrupt) : undefined;
      try {
        await waitUntil(() => register.kinds.length > 0);

        // Act: 割り込み点で割り込みを起こしながら B へ差し替える。
        let replaced: ReturnType<typeof settle>;
        if (point === "read") {
          const stream = createHangingNodeStream();
          replaced = settle(
            register.replaceSource({ stream }, { signal: controller.signal }),
          );
          await sleep(30);
          interrupt();
          stream.end(bBuffer);
        } else {
          replaced = settle(
            register.replaceSource(
              { path: b.path },
              { signal: controller.signal },
            ),
          );
          if (hold) {
            await hold.reached;
            interrupt();
            hold.release();
          }
        }
        const outcome = await replaced;
        const interruptionOutcome = await settle(
          interruptionResult ?? Promise.resolve(),
        );

        // Assert: replaceSource と割り込みの結果は表のとおり。
        expect(hook?.called() ?? true).toBe(true);
        expect(outcomeName(outcome)).toBe(expected.replace);
        if (expected.interruption) {
          expect(outcomeName(interruptionOutcome)).toBe(expected.interruption);
        }

        if (expected.tag === undefined) {
          // Assert: register.stop() の後はトラックが終わる。
          expect(tracks.every((track) => track.readyState === "ended")).toBe(
            true,
          );
          // Act / Assert: stop は終端ではない。live なトラックがないので差し替えは遅延で resolve し、次の取得は B を送る。
          expect(
            outcomeName(await settle(register.replaceSource({ path: b.path }))),
          ).toBe("resolve");
          const fresh = await take({ video: true });
          await expectRtpWithin(fresh.video!, 1_000);
          await expectVideoTag(fresh.video!, 2);
          return;
        }

        // Assert: live なトラックはすべて 1 秒以内に RTP を受け取り、映像は表のソースを送る。
        for (const track of tracks.filter(
          ({ readyState }) => readyState === "live",
        )) {
          await expectRtpWithin(track, 1_000);
          if (track.kind === "video") {
            await expectVideoTag(track, expected.tag);
          }
        }
        // Assert: register の kinds にある kind を新たに取得すると、エンジンが再生している同じソースが届く。
        expect(register.kinds.length).toBeGreaterThan(0);
        for (const track of tracks.filter(
          ({ readyState }) => readyState === "live",
        )) {
          expect(register.kinds).toContain(track.kind);
        }
        for (const kind of [...register.kinds]) {
          const fresh = await take({ [kind]: true });
          const track = fresh[kind]!;
          await expectRtpWithin(track, 1_000);
          if (kind === "video") {
            await expectVideoTag(track, expected.tag);
          }
        }
      } finally {
        hold?.release();
        hold?.restore();
        hook?.restore();
        for (const track of tracks) {
          track.stop();
        }
        register.stop();
        cleanup();
      }
    },
  );
});

function runInterruption(
  interruption: Interruption,
  context: {
    register: Mp4WebmRegister;
    take: (constraints: {
      audio?: boolean;
      video?: boolean;
    }) => Promise<unknown>;
    video: MediaStreamTrack;
    controller: AbortController;
    newer: string;
  },
): Promise<unknown> | undefined {
  switch (interruption) {
    case "abort":
      // abort の理由が AbortError でなくても AbortError で reject する。
      context.controller.abort(new Error("custom reason"));
      return undefined;
    case "newerCall":
      return context.register.replaceSource({ path: context.newer });
    case "newerCallFails":
      return context.register.replaceSource({
        binary: Buffer.from("not an mp4 / webm file"),
      });
    case "lastTrackStop":
      context.video.stop();
      return undefined;
    case "sameKindGetUserMedia":
      return context.take({ video: true });
    case "newKindGetUserMedia":
      return context.take({ audio: true });
    case "registerStop":
      context.register.stop();
      return undefined;
  }
}

async function settle(promise: Promise<unknown>) {
  try {
    await promise;
    return { ok: true as const };
  } catch (error) {
    return { ok: false as const, error };
  }
}

function outcomeName(outcome: Awaited<ReturnType<typeof settle>>) {
  if (outcome.ok) {
    return "resolve";
  }
  return outcome.error instanceof DOMException
    ? outcome.error.name
    : String(outcome.error);
}

async function expectRtpWithin(track: MediaStreamTrack, timeoutMs: number) {
  const capture = captureTrackRtp(track);
  try {
    await waitUntil(() => capture.packets.length > 0, timeoutMs);
  } finally {
    capture.dispose();
  }
}

/** Frame tags of the captured packets; the first frame may be partial and is skipped. */
function frameTags(packets: ReturnType<typeof captureTrackRtp>["packets"]) {
  return splitFrames(packets.map(({ packet }) => packet))
    .slice(1)
    .map((frame) => vp8FrameInfo(frame).tag);
}

async function expectVideoTag(track: MediaStreamTrack, tag: number) {
  const capture = captureTrackRtp(track);
  try {
    // 切り替え直後に旧ソースの残りが届くことがあるので、目的の tag が現れてから 5 フレームを見る。
    await waitUntil(() => {
      const tags = frameTags(capture.packets);
      const first = tags.indexOf(tag);
      return first >= 0 && tags.length - first >= 5;
    }, 2_000);
    const tags = frameTags(capture.packets);
    expect(new Set(tags.slice(tags.indexOf(tag)))).toEqual(new Set([tag]));
  } finally {
    capture.dispose();
  }
}
