import { randomBytes } from "crypto";
import { describe, expect, test } from "vitest";
import {
  propertyOptions,
  propertySeeds,
  seededRandom,
} from "../../../../pbt/src";
import { spoolStream } from "../../../src/nonstandard/userMedia/spooledFile";
import {
  createCountingStream,
  createH264Mp4,
} from "../../nonstandard/remoteMediaPlayerTestUtils";
import {
  recordingFileSystem,
  waitUntil,
} from "../../nonstandard/userMediaTestUtils";

/**
 * `spoolStream` (the polyfill `stream` input, ticket 7cfeeb33 4.5 / C12 / C13)
 * for any byte content, chunking (sizes 1 B to 24 KiB, empty chunks in a web
 * stream) and stream kind a seed draws: the temporary file is unlinked with
 * its directory before the first write, each chunk is pulled only after the
 * previous one is written (bytes pulled minus bytes written never exceeds the
 * chunk being written), and the file holds the stream's bytes (`size`,
 * random range reads, `head` = the first 64 KiB). Then a random sequence of
 * `acquire` / release / read follows a reference-count model: the handle
 * stays open while a reference is held and closes once the last one goes;
 * a release function runs once however often it is called, and a read after
 * the last release throws.
 *
 * CI runs `WERIFT_SPOOLED_FILE_SEEDS` (default 20) seeds from
 * `WERIFT_SPOOLED_FILE_SEED` (default 1), `WERIFT_SPOOLED_FILE_STEPS`
 * (default 30) reference operations each. Deterministic (the stream is pulled
 * one chunk at a time), so no retry.
 */
const { cases, steps, title, seedSelected } = propertySeeds(
  "WERIFT_SPOOLED_FILE",
  { seeds: 20, steps: 30 },
);

const HEAD_BYTES = 64 * 1024;

const exercised = {
  emptyChunks: 0,
  pastHead: 0,
  belowHead: 0,
  doubleRelease: 0,
  closedByAcquired: 0,
};

describe("spooled file property", propertyOptions(30_000), () => {
  test.each(cases)(
    title(
      "一時ファイルは 1 チャンクずつ書かれて入力と同じ中身になり、参照がなくなったときだけ閉じる",
    ),
    async ({ seed }) => {
      // Arrange: seed が選んだ中身・チャンク分割・ストリームの種類と、書き込みを記録するファイルシステム。
      const rng = seededRandom(seed);
      const kind = rng.pick(["readable", "web"] as const);
      const size = rng.pick([
        0,
        rng.int(1, HEAD_BYTES),
        rng.int(HEAD_BYTES, 300_000),
      ]);
      const bytes = randomBytes(size);
      const maxChunk = rng.pick([16, 1024, 24 * 1024]);
      const sizes: number[] = [];
      const chunkSize = (index: number) => {
        sizes[index] ??=
          kind === "web" && rng.chance(0.05) ? 0 : rng.int(1, maxChunk + 1);
        return sizes[index];
      };
      const { stream, state } = createCountingStream(bytes, {
        kind,
        chunkSize,
      });
      /** Bytes pulled from the stream when each write started. */
      const pulledAtWrite: number[] = [];
      const { fileSystem, record } = recordingFileSystem({
        onWrite: () => pulledAtWrite.push(state.pulled),
      });

      // Act: 一時ファイルへ書き出す。
      const file = await spoolStream(stream, new AbortController().signal, {
        fileSystem,
      });

      // Assert: 書き出しを始めた時点で一時ファイルとディレクトリは消えている。
      expect(record.writes.every((w) => !w.directoryExists)).toBe(true);
      // Assert: 各書き込みの時点で、読んだバイト数は書き終えたバイト数 + 書いているチャンクまで。
      // (通常のファイルへの write は 1 回で書き切るので、空でないチャンクごとに 1 回書く。)
      const chunks = state.history
        .map((end, i) => end - (state.history[i - 1] ?? 0))
        .filter((length) => length > 0);
      expect(pulledAtWrite.length).toBe(chunks.length);
      let written = 0;
      pulledAtWrite.forEach((pulled, i) => {
        expect(pulled - written).toBeLessThanOrEqual(chunks[i]);
        written += chunks[i];
      });
      // Assert: 大きさ・中身 (ランダムな範囲) ・先頭 64 KiB は入力と同じ。
      expect(file.size).toBe(size);
      expect(file.head).toEqual(bytes.subarray(0, HEAD_BYTES));
      for (let i = 0; i < 4 && size > 0; i++) {
        const start = rng.int(0, size);
        const end = rng.int(start, size + 1);
        expect(Buffer.from(await file.read(start, end))).toEqual(
          bytes.subarray(start, end),
        );
      }
      if (sizes.includes(0)) exercised.emptyChunks++;
      if (size > HEAD_BYTES) exercised.pastHead++;
      else exercised.belowHead++;

      // Act / Assert: acquire / release / read を参照数のモデルと照らし合わせる。
      const handle = record.handles[0];
      const releases: { release: () => void; released: boolean }[] = [];
      let creatorHeld = true;
      let model = 1;
      for (let step = 0; step < steps && model > 0; step++) {
        const op = rng.pick([
          "acquire",
          "release",
          "release",
          "creator",
          "read",
        ] as const);
        if (op === "acquire") {
          releases.push({ release: file.acquire(), released: false });
          model += 1;
        } else if (op === "release" && releases.length > 0) {
          const entry = rng.pick(releases);
          if (entry.released) exercised.doubleRelease++;
          else model -= 1;
          entry.release();
          entry.released = true;
        } else if (op === "creator" && creatorHeld) {
          file.release();
          creatorHeld = false;
          model -= 1;
        } else if (op === "read" && size > 0) {
          const start = rng.int(0, size);
          expect(Buffer.from(await file.read(start, size))).toEqual(
            bytes.subarray(start),
          );
        }
        // Assert: 参照数はモデルと同じで、参照がある間はファイルハンドルが開いている。
        expect(file.referenceCount).toBe(model);
        if (model > 0) expect(handle.fd).not.toBe(-1);
      }
      if (model > 0 && !creatorHeld) exercised.closedByAcquired++;

      // Act: 残った参照をすべて手放す。
      if (creatorHeld) file.release();
      for (const entry of releases) entry.release();

      // Assert: 最後の参照でハンドルが閉じ、以後の読み込みはエラーになる。
      expect(file.referenceCount).toBe(0);
      await waitUntil(() => handle.fd === -1);
      await expect(file.read(0, Math.min(1, size))).rejects.toThrow("released");
      expect(() => file.acquire()).toThrow("released");
    },
  );

  test.skipIf(seedSelected)(
    "seeds exercised empty chunks, files past and within the head, repeated releases and the last release by an acquirer",
    () => {
      // Assert: 空のチャンク・64 KiB を超える / 超えないファイル・二重の release・acquire した側の最後の release を調べた。
      for (const count of Object.values(exercised))
        expect(count).toBeGreaterThan(0);
    },
  );
});

describe("spooled file fixed cases", () => {
  test.each(["readable", "web"] as const)(
    "a stream is written to an unlinked temporary file at most one chunk ahead of the disk (%s)",
    async (kind) => {
      // Arrange: 1 KiB ずつ渡すストリームと、書き込みを記録するファイルシステムを用意する。
      const media = await createH264Mp4({ seconds: 2, fillerBytes: 2048 });
      const chunk = 1024;
      const { stream, state } = createCountingStream(media, {
        kind,
        chunkSize: chunk,
      });
      const pulledAtWrite: number[] = [];
      const { fileSystem, record } = recordingFileSystem({
        onWrite: () => pulledAtWrite.push(state.pulled),
      });

      // Act: 一時ファイルへ書き出す。
      const file = await spoolStream(stream, new AbortController().signal, {
        fileSystem,
      });
      try {
        // Assert: 書き出しを始めた時点で一時ファイルとディレクトリは消えている。
        expect(record.writes.length).toBeGreaterThan(10);
        expect(record.writes.every((w) => !w.directoryExists)).toBe(true);
        // Assert: 各書き込みの時点で、読んだバイト数と書き終えたバイト数の差は 1 チャンク以下。
        pulledAtWrite.forEach((pulled, index) => {
          expect(pulled - index * chunk).toBeLessThanOrEqual(chunk);
        });
        // Assert: 一時ファイルの中身・大きさ・先頭バイトは入力と同じ。
        expect(file.size).toBe(media.length);
        expect(Buffer.from(await file.read(0, file.size))).toEqual(media);
        expect(file.head).toEqual(media.subarray(0, file.head.length));
      } finally {
        file.release();
      }
      // Assert: 最後の参照を手放すとファイルハンドルは閉じる。
      expect(file.referenceCount).toBe(0);
      await waitUntil(() => record.handles[0].fd === -1);
    },
  );
});
