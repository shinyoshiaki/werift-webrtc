# 更なる werift:sans-io 対応を進める計画を立てて実施する

## 1. 目的と背景

RTP パケットの生成・解析・再送処理を、ネットワークやログに依存せず、固定版 scriptc でライブラリ化できる範囲に加える。既存の TypeScript 利用者が同じ API とパケット形式を使い続けられることを前提とする。

**確認済みの現状（78d821563）**

- `node tools/sans-io/check.mjs --list` で 7 パッケージ計 109 ファイル（うち rtp 31）、静的違反 0 件。[後続プラン](../design/sans-io-followup-plan.md) §2.2 の第 2 段階までの件数と一致する。common の専用 barrel 導入など A の手順 1〜6 と C の一部は実施済み。
- 同文書 §3 C は、未対応の `packages/rtp/src/rtp/rtp.ts` にあるオブジェクトの展開、`Object.assign`、`any[]` を scriptc 0.4.11 の障害として記録している。現行ソースにも該当箇所がある。実行時に読み込む `packages/common/src/bits.ts` はマーカー付き。
- `padding.ts` と `rtx.ts` はともに同じディレクトリの `./rtp` から `RtpHeader` と `RtpPacket` を実行時に読み込む。ここを先に解消すると、両ファイルに加えて codec や SRTP ヘッダー処理も再評価できる。

**今回の実施範囲**　後続プラン C のうち、新たにマーカーを付ける対象を `packages/rtp/src/rtp/` 配下の **`rtp.ts`、`padding.ts`、`rtx.ts` の 3 ファイルに限定する**。3 ファイルの実行時依存は、既に対応済みの `bits.ts` までで閉じる。パケット本体と、それを直接使う padding・RTX を同じパッケージの既存テストで検証できるため、この単位を採用する。対応に必要な RTP の facade、テスト、設計記録の更新も含める。

**実装時の確認事項**　今回の調査では scriptc を実行していない。過去の診断の再現性と、依存解消後に各ファイル固有の障害が残るかは実装時に確認する。

## 2. 実装する変更と順序

1. `packages/rtp/src/rtp/rtp.ts` の公開クラスを固定版 scriptc で扱える形に直す。ヘッダーの初期化、CSRC と拡張の読み取り、パケットの浅い複製を対象とする。
2. 同ディレクトリの `padding.ts` と `rtx.ts` を順に検証し、残る診断を解消する。3 ファイルとも先頭行に `// werift:sans-io` を置き、空行を挟んで既存の本文を続ける。
3. 各ファイルの対応と同時に `tools/sans-io/scriptc/rtp.entry.mts` と `rtp.exports.json` を更新する。入力バイト列からの復元・clone・再直列化、padding 専用パケットの生成、RTX の wrap / unwrap を呼び出し、結果を bytes または数値で返す。各関数の名前・引数・戻り値を両ファイルで一致させる。
4. `docs/design/sans-io-followup-plan.md` に実施結果、増減、残った診断、次に着手できる依存先を追記する。次候補は `rtp/{continuity,sendHeaderExtensions}.ts`、`srtp/packet.ts`、codec 群。型だけの依存と実行時依存を分けて記録する。

**後続に残す範囲**　`rtcp/rtcp.ts` は現在も `debug` と通常の common barrel に依存する。B のログ分離と RTCP 側の C が済んでから A の手順 7（内部用 RTP barrel）に進む。独立した E（STUN の IP 判定）、D（暗号処理の注入）、他パッケージの書き換え、scriptc 更新や CI 追加は本件に含めない。

## 3. 技術的な進め方

- 実装前に対象ごとの既存テストを確認し、不足する境界ケースを追加する。対象 3 ファイルを上記の順に一つずつマーカーと facade の検査対象に入れ、診断コード・位置・到達区分を確認する。未マーカーのままの検査成功を対象ファイルの合格と扱わない。
- `RtpHeader` の `Object.assign(this, props)` は、対応済みの `src/rtcp/header.ts` を参考に、宣言済みの各フィールドについて指定の有無を確認して代入する。省略時の既定値と明示的な `undefined` を区別する。`RtpPacket.clone()` のスプレッドは、ヘッダーのみ別インスタンスとし、配列と payload の参照を共有する現行の複製方法を保つ。
- `RtpHeader.deSerialize` では現在、CSRC を配列生成時に読み、後続ループで再読している。長さ検査後に固定ヘッダー直後（offset 12）から 4 バイトずつ `number[]` に一度だけ読み、続く拡張の開始位置を求める。拡張配列の展開も必要に応じて型付きの配列への追加に替える。
- `RtpPacket.clear()` の `null as any` など、過去の診断だけでは可否が分からない箇所は実測する。新しい障害があれば最小の再現経路を特定し、公開型や実行時の意味を変えずに解消する。

## 4. 制約と注意点

- ルート `AGENTS.md` Do 14 と `packages/rtp/AGENTS.md` に従う。実行時 import はマーカー付きの葉または専用 barrel に限定し、型依存には `import type` を使う。ログ、Event、タイマー、非同期処理、外部 I/O を持ち込まない。静的検査の緩和、既存マーカーの削除、facade の呼び出し省略で回避しない。
- `packages/rtp/src/index.ts` は公開入口。既存の export、ブラウザー向けの `import "buffer"`、コンストラクタとメソッドの型を維持する。明示代入で未宣言プロパティのコピーが失われる可能性があるため、利用箇所を調べる。差が残る場合は影響と互換策を明記し、採用する変更を `changelog.md` に記録する。
- 通常の RTP 解析では padding 長の検証を維持する。`src/srtp/packet.ts` の認証前だけは末尾が暗号文のため、従来どおり `validatePadding: false` を許容し、認証後に検証する。
- テストは Arrange / Act / Assert 形式とし、共通準備は `packages/rtp/tests/rtp/rtpTestUtils.ts` に集約する。Act と Assert に日本語コメントを付ける。

## 5. 完了条件と確認方法

- [ ] `packages/rtp/tests/rtp/{packet,rtx,sendPath}.test.ts` と `tests/srtp/` の既存テストおよび不足分の追加テストで以下を確認する。
  - 既知のバイト列で CSRC 0 件・複数件・15 件、拡張なし・1 バイト形式・2 バイト形式・未知プロファイルの値と `payloadOffset` が一致する。切り詰めたヘッダーや拡張を拒否する。
  - padding 長 1・255、padding のみのパケット、長さ 0・残量超過の拒否、SRTP 認証前後の検証差を確認する。RTX 往復で元のシーケンス番号と payload が戻り、2 バイト未満の RTX payload を拒否する。
  - 初期値と明示指定、clone 後のヘッダーの独立性と配列・Buffer の参照共有を確認する。
- [ ] `npm run format` 後に `node tools/sans-io/check.mjs --list` の出力を実装前と比較し、本件による追加が §1 の 3 パスのみで、削除がないことを確認する。調査時の基準では全体 109 → 112 件、rtp 31 → 34 件。他の変更で基準件数が変わった場合もパスの差分で判定する。
- [ ] `npm run sans-io:check` と `npm run test:sans-io` が成功する。Node.js 24 以上で手動の `npm run sans-io:scriptc` を実行し、固定版 0.4.11 で facade の網羅漏れなし、static-only coverage の reached / unreached / deferred 全区分で error なし、全 7 パッケージの `.lib.a` 生成を確認する。
- [ ] `npm test --workspace packages/rtp`（公開宣言の `type:public` を含む）、ルートの `npm run type`、`npm run test:small`、後続 C の `npm run e2e` が成功する。E2E 前に `npm run install:browsers` を実行する。公開 API・Typedoc に差分が生じた場合は `npm run doc:check`、ブラウザー互換性に影響する場合は RTP の `npm run test:browser` も確認する。
- [ ] 長時間の検証前にリビジョン・未コミット差分・目的を共有し、IDE 環境では重い検証を `ticket queue-command` 経由で実行する。PR に Node.js と scriptc の版、検証結果、対象ファイルの増減と互換性の確認結果を記録する。未解消の障害があれば診断と再現手順を残し、対象が未対応のまま完了扱いにしない。
