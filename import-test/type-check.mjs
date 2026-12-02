// npm 配布物 (packages/webrtc の `npm pack`) の型宣言を、利用側と同じ条件で型検査する。
//
// ワークスペースのソース参照 (`npm run type`) は `stripInternal` 後の欠落を
// 検出できないため、tarball を一時 ESM プロジェクトに入れて
// `skipLibCheck: false` の `tsc --noEmit` を実行する。設定は Homebridge
// Config UI X 相当 (`NodeNext`, `strict: false`) と `strict: true` の 2 つ。
// 対象は werift の tarball のみ (werift-ice 単体の tarball は検査しない)。
// 前提: packages/webrtc が build 済み (`npm test` が先に build する)。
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
const npm = "npm";
const npmFlags = [
  "--prefer-offline",
  "--no-audit",
  "--no-fund",
  "--no-update-notifier",
];

/** 型検査する設定。どちらも宣言ファイルの検査を省略しない。 */
const modes = {
  homebridge: { strict: false },
  strict: { strict: true },
  // DOM の型が公開宣言へ漏れていないこと (Node だけを対象とする利用者)
  nodom: { strict: true, lib: ["ES2024"] },
};

/** 検査対象の宣言が実際に読まれたことを確かめるファイル (空振り防止)。 */
const mustRead = [
  "node_modules/werift/lib/webrtc/src/index.d.ts",
  "node_modules/werift/lib/webrtc/src/media/rtpReceiver.d.ts",
  "node_modules/werift/lib/webrtc/src/transceiverManager.d.ts",
  "node_modules/werift/lib/dtls/src/engine/v1_3/connection.d.ts",
  "node_modules/werift/lib/ice/src/dns/lookup.d.ts",
  "node_modules/werift/lib/webrtc/src/nonstandard/index.d.ts",
];

const rootPackage = JSON.parse(
  readFileSync(join(repoRoot, "package.json"), "utf8"),
);
const tsc = createRequire(join(repoRoot, "package.json")).resolve(
  "typescript/bin/tsc",
);

// macOS の tmpdir は /var -> /private/var のシンボリックリンク。tsc --listFiles は実パスを出すため実パスにそろえる
const work = realpathSync(mkdtempSync(join(tmpdir(), "werift-types-")));
try {
  // Arrange: ワークスペースの外に一時プロジェクトを作り、開発用 @types やパス別名が届かないことを確かめる
  if (!relative(repoRoot, work).startsWith("..")) {
    throw new Error(`temporary project ${work} must be outside ${repoRoot}`);
  }
  // Arrange: build 済みの packages/webrtc を tarball にする
  const packed = JSON.parse(
    execFileSync(npm, ["pack", "--json", "--pack-destination", work], {
      cwd: webrtcDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    }),
  );
  const tarball = packed[0].filename;
  // Arrange: tarball と利用側自身の @types/node だけを依存に持つ ESM プロジェクトを用意する
  writeFileSync(
    join(work, "package.json"),
    `${JSON.stringify(
      {
        name: "werift-types-consumer",
        private: true,
        type: "module",
        dependencies: { werift: `file:./${tarball}` },
        devDependencies: {
          "@types/node": rootPackage.devDependencies["@types/node"],
        },
      },
      null,
      2,
    )}\n`,
  );
  copyFileSync(join(here, "types", "consumer.ts"), join(work, "consumer.ts"));
  for (const [name, { strict, lib }] of Object.entries(modes)) {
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
          include: ["consumer.ts"],
        },
        null,
        2,
      )}\n`,
    );
  }
  execFileSync(npm, ["install", ...npmFlags], { cwd: work, stdio: "inherit" });

  for (const name of Object.keys(modes)) {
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
    // Assert: 公開エントリから WebRTC / DTLS / ICE の宣言まで実際に読まれている
    const missing = mustRead.filter((file) => !listed.has(file));
    if (missing.length > 0) {
      process.exitCode = 1;
      console.error(
        `[types:${name}] declarations were not checked: ${missing.join(", ")}`,
      );
      continue;
    }
    console.log(`[types:${name}] ${tarball}: 0 errors (${listed.size} files)`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
