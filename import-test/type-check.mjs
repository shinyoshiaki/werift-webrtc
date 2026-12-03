// npm 配布物 (packages/webrtc と packages/ice の `npm pack`) の型宣言を、利用側と同じ条件で型検査する。
//
// ワークスペースのソース参照 (`npm run type`) は `stripInternal` 後の欠落を
// 検出できないため、tarball を一時 ESM プロジェクトに入れて
// `skipLibCheck: false` の `tsc --noEmit` を実行する。werift の構成は 4 つ:
// Homebridge Config UI X 相当 (`NodeNext`, `strict: false`)、`strict: true`、
// DOM なし (`lib: ES2024`)、公開エントリから辿れない宣言も含む tarball 内の全 `.d.ts`
// (DOM 前提の polyfill と、polyfill だけが使う nonstandard/userMedia を除く)。
// werift-ice は利用側コードと tarball 内の全 `.d.ts` を `strict: true` で検査する。
// 検査に使う TypeScript はワークスペースの版 (公開宣言は TypeScript 5.7 以上が前提)。
// 前提: packages/webrtc が build 済み (`npm test` が先に build する)。werift-ice はここで build する。
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const webrtcDir = join(repoRoot, "packages", "webrtc");
const iceDir = join(repoRoot, "packages", "ice");
const npm = "npm";
const npmFlags = [
  "--prefer-offline",
  "--no-audit",
  "--no-fund",
  "--no-update-notifier",
];

/** 利用側コードから実際に読まれたことを確かめる宣言 (空振り防止)。 */
const weriftMustRead = [
  "node_modules/werift/lib/webrtc/src/index.d.ts",
  "node_modules/werift/lib/webrtc/src/media/rtpReceiver.d.ts",
  "node_modules/werift/lib/webrtc/src/transceiverManager.d.ts",
  "node_modules/werift/lib/dtls/src/engine/v1_3/connection.d.ts",
  "node_modules/werift/lib/ice/src/dns/lookup.d.ts",
  "node_modules/werift/lib/webrtc/src/nonstandard/index.d.ts",
];
const iceMustRead = [
  "node_modules/werift-ice/lib/ice/src/index.d.ts",
  "node_modules/werift-ice/lib/ice/src/dns/lookup.d.ts",
  "node_modules/@types/multicast-dns/index.d.ts",
];
/** 全 `.d.ts` の検査で辿れない宣言が実際に読まれたことを確かめるファイル */
const allMustRead = [
  "node_modules/werift/lib/dtls/src/internal.d.ts",
  "node_modules/werift/lib/ice/src/internal/sped.d.ts",
  "node_modules/werift/lib/rtp/src/extra/processor/webmFileWriter.d.ts",
  "node_modules/werift/lib/webrtc/src/negotiation/bundleTopology.d.ts",
];

/**
 * 型検査する設定。どれも宣言ファイルの検査を省略しない。
 * `files` は tsconfig の `include`。`.d.ts` の glob は tarball 内の宣言を直接検査する。
 */
const modes = {
  homebridge: {
    strict: false,
    files: ["consumer.ts"],
    mustRead: weriftMustRead,
  },
  strict: { strict: true, files: ["consumer.ts"], mustRead: weriftMustRead },
  // DOM の型が公開宣言へ漏れていないこと (Node だけを対象とする利用者)
  nodom: {
    strict: true,
    lib: ["ES2024"],
    files: ["consumer.ts"],
    mustRead: weriftMustRead,
  },
  // 公開エントリから辿れない宣言も、stripInternal で消えた型を参照していないこと
  all: {
    strict: true,
    files: ["node_modules/werift/lib/**/*.d.ts"],
    exclude: [
      // DOM と同名のグローバルを宣言する (DOM なしの lib が前提)
      "node_modules/werift/lib/webrtc/src/polyfill/**",
      // polyfill だけが使い、mediabunny 経由で @types/dom-webcodecs (DOM と衝突) を読む
      "node_modules/werift/lib/webrtc/src/nonstandard/userMedia.d.ts",
      "node_modules/werift/lib/webrtc/src/nonstandard/userMedia/**",
    ],
    mustRead: [...weriftMustRead, ...allMustRead],
  },
  ice: {
    strict: true,
    files: ["ice-consumer.ts", "node_modules/werift-ice/lib/**/*.d.ts"],
    mustRead: iceMustRead,
  },
};

const rootPackage = JSON.parse(
  readFileSync(join(repoRoot, "package.json"), "utf8"),
);
const tsc = createRequire(join(repoRoot, "package.json")).resolve(
  "typescript/bin/tsc",
);

/** build 済みのパッケージを `dir` に tarball として出力し、ファイル名を返す */
function pack(packageDir, dir) {
  const packed = JSON.parse(
    execFileSync(npm, ["pack", "--json", "--pack-destination", dir], {
      cwd: packageDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }),
  );
  return packed[0].filename;
}

// macOS の tmpdir は /var -> /private/var のシンボリックリンク。tsc --listFiles は実パスを出すため実パスにそろえる
const work = realpathSync(mkdtempSync(join(tmpdir(), "werift-types-")));
try {
  // Arrange: ワークスペースの外に一時プロジェクトを作り、開発用 @types やパス別名が届かないことを確かめる
  if (!relative(repoRoot, work).startsWith("..")) {
    throw new Error(`temporary project ${work} must be outside ${repoRoot}`);
  }
  // Arrange: build 済みの packages/webrtc と、ここで build した packages/ice を tarball にする
  execFileSync(npm, ["run", "build"], { cwd: iceDir, stdio: "inherit" });
  const tarballs = {
    werift: pack(webrtcDir, work),
    "werift-ice": pack(iceDir, work),
  };
  // Arrange: tarball と利用側自身の @types/node だけを依存に持つ ESM プロジェクトを用意する
  writeFileSync(
    join(work, "package.json"),
    `${JSON.stringify(
      {
        name: "werift-types-consumer",
        private: true,
        type: "module",
        dependencies: Object.fromEntries(
          Object.entries(tarballs).map(([name, file]) => [
            name,
            `file:./${file}`,
          ]),
        ),
        devDependencies: {
          "@types/node": rootPackage.devDependencies["@types/node"],
        },
      },
      null,
      2,
    )}\n`,
  );
  for (const file of ["consumer.ts", "ice-consumer.ts"]) {
    copyFileSync(join(here, "types", file), join(work, file));
  }
  for (const [name, { strict, lib, files, exclude }] of Object.entries(modes)) {
    writeFileSync(
      join(work, `tsconfig.${name}.json`),
      `${JSON.stringify(
        {
          compilerOptions: {
            target: "ES2024",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            types: ["node"],
            strict,
            ...(lib ? { lib } : {}),
            skipLibCheck: false,
            noEmit: true,
          },
          include: files,
          ...(exclude ? { exclude } : {}),
        },
        null,
        2,
      )}\n`,
    );
  }
  execFileSync(npm, ["install", ...npmFlags], { cwd: work, stdio: "inherit" });

  for (const [name, { mustRead }] of Object.entries(modes)) {
    // Act: 配布物の宣言ファイルを含めて tsc --noEmit で型検査する
    const result = spawnSync(
      process.execPath,
      [tsc, "-p", `tsconfig.${name}.json`, "--listFiles"],
      { cwd: work, encoding: "utf8" },
    );
    const listed = new Set(
      result.stdout
        .split("\n")
        .filter((line) => line.startsWith("/"))
        .map((file) => relative(work, file)),
    );
    const errors = result.stdout
      .split("\n")
      .filter((line) => line && !line.startsWith("/"));

    // Assert: 型エラーが 0 件で終了する
    if (result.status !== 0 || errors.length > 0) {
      process.exitCode = 1;
      console.error(`[types:${name}] tsc failed (exit ${result.status})`);
      console.error(errors.join("\n") || result.stderr);
      continue;
    }
    // Assert: 検査対象の宣言 (WebRTC / DTLS / ICE、辿れない宣言、werift-ice) が実際に読まれている
    const missing = mustRead.filter((file) => !listed.has(file));
    if (missing.length > 0) {
      process.exitCode = 1;
      console.error(
        `[types:${name}] declarations were not checked: ${missing.join(", ")}`,
      );
      continue;
    }
    console.log(`[types:${name}] 0 errors (${listed.size} files)`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
