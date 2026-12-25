# [WebRTC/SDP] 未対応の media kind を含む offer を全体拒否せず、該当 m-line のみ port 0 で拒否する

- GitHub Issue: https://github.com/shinyoshiaki/werift-webrtc/issues/985
- 調査時点: `d4d1084a1`(ソースは develop `09e274a6d` と同じ)、werift `0.29.4`
- 根拠の区別: **[確認]** = コードまたは実行で確認した。**[試作]** = `/tmp` のコピーに最小の試作を当てて実測した(リポジトリのソースは未変更)。**[未確認]** = 推測、または未実施。

この文書では、`audio` / `video` / `application` 以外の media type を「未対応 kind」と呼ぶ。

## 1. 目的と背景

remote offer に未対応 kind の m-line が 1 つでもあると、`setRemoteDescription()` が失敗し、対応済みの音声や DataChannel も交渉できない。RFC 3264 §6 と RFC 9429 §5.3.1 のとおり、その m-section だけを port 0 で拒否し、残りの交渉を続けられるようにする。

- 下流の [react-x11-components #3821](https://github.com/sidorares/react-x11-components/pull/3821) は、未対応 kind を `m=audio 0 ...` に置き換えて werift に渡し、answer で元に戻している。本対応でこの回避策は不要になる。
- 同 PR が直した「`a=rtpmap` のない `a=rtcp-fb`」は、下流の置換で生じた不整合である。werift の SDP 検証は緩めない。

### 現状 [確認]

音声 + 映像の offer で、映像の kind を `unicorns` に書き換えた結果:

| offer の未対応 m-line | 結果 |
| --- | --- |
| port 9(末尾、先頭 = BUNDLE tag、単独のどれでも) | `OperationError: Unsupported media kind` |
| port 0 | 同上(拒否済みの m-line でも失敗する) |
| proto が `udp`、`RTP/AVP2`、`TCP/MRCPv2` | `Error: m line not found`(parse の段階で失敗) |

失敗する箇所は、Issue に書かれた 2 か所のほかにもある。

| 箇所 | 内容 |
| --- | --- |
| `packages/webrtc/src/negotiation/descriptionValidation.ts:268-273` | port を見ずに throw |
| `packages/webrtc/src/negotiation/remoteMediaApplication.ts:197-199` | `invalid media kind` を throw |
| `packages/webrtc/src/sdpManager.ts:1187-1188` | answer 生成時に `invalid kind` を throw |
| `packages/webrtc/src/sdp.ts:197` | m-line の正規表現が proto を `[A-Z/]+` に限定 |

## 2. 実装する内容

1. 未対応 kind を含む remote offer を受け付け、answer では該当 m-line を port 0 にする。kind、proto、位置、MID は offer のまま保ち、BUNDLE group からは外す。
2. offer 側がすでに port 0 の場合と、`a=bundle-only` 付きの場合も拒否として扱う。
3. 未対応 kind には transceiver、SCTP transport、ICE / DTLS transport を作らない。`track` イベントも出さない。
4. `remoteDescription.sdp` の m-line は、受信した port のまま返す。
5. 自分が次に出す offer では、拒否済みの未対応 m-line を同じ kind、proto、MID、位置の port 0 で再掲する。
6. 拒否済みの位置を再利用できるようにする。
   - ローカル: `addTransceiver()` / `addTrack()` で追加した audio / video が、新しい MID でその位置を使う(RFC 9429 §5.2.2 の MUST)。
   - リモート: 新しい MID と別の kind(対応済み、未対応のどちらも)でその位置を使う offer を受け付ける。
7. 未対応 m-line が BUNDLE tag でも、残りの member の transport を保つ。
8. 未対応 m-line 宛ての ICE candidate を例外にしない。BUNDLE で共有する transport の候補は失わない(3.4)。
9. remote answer / pranswer の media type が offer と違う場合の拒否は維持し、エラー名を `InvalidAccessError` に変える(3.5)。

### 対象外

- 未対応 kind のメディア送受信、および未対応 kind を自分から新規に offer する API。
- SDP 検証(rtcp-fb、fmtp、payload type など)の緩和。
- 共通 codec のない audio / video の拒否(#705 / #721)の動作変更。
- 拒否済みの未対応位置を DataChannel の m-line に使うこと。現状どおり末尾に追加する。
- `third_party/wpt` submodule の更新(5.3)。

## 3. 実装アプローチ

### 3.1 推奨: remote offer の解析時に、内部では port 0 として扱う

`SDPManager.parseSdp()` には、bundle-only の m-line の内部 port を書き換え、出力時に元の port へ戻す前例がある(`acceptBundleOnlyMedia` / `acceptedBundleOnly`)。同じ形で、remote offer の未対応 kind の内部 port を 0 にし、受信した port を別フィールド(例: `@internal` の `offeredPort`)に残す。

この方式なら、既存の「port 0 = 拒否」の判定(MID / kind の再利用、payload type と header extension の安定性、transport の準備、answer 生成)がそのまま働く。各所に未対応 kind の分岐を足す方式より、漏れが起きにくい。

- 書き換えは `acceptBundleOnlyMedia` の後、`validateSections` の前に行う。bundle-only の未対応 kind は `acceptedBundleOnly` を外し、受信 port 0 として残す。
- 対象は remote offer だけとする。answer / pranswer は `validateSections` の offer との照合で判定する。
- 対応 kind の判定は 1 つの関数にまとめ、新しく触る箇所で使う。

### 3.2 変更箇所

| ファイル | 変更 |
| --- | --- |
| `sdp.ts` | 受信 port の保持と `toString()` への反映。未対応 kind に限り proto を任意の token として受け付ける。`audio` / `video` / `application` の正規表現は変えない |
| `sdpManager.ts` `parseSdp` | 3.1 の書き換え |
| `sdpManager.ts` `validateSections` | remote answer の kind 不一致を `InvalidAccessError` にする |
| `sdpManager.ts` `buildOfferSdp` | 再利用の条件(838 行)と、予約済み位置の条件(964 行付近)の**両方**で、未対応 kind の位置を audio / video に開放する |
| `negotiation/descriptionValidation.ts` | 未対応 kind の throw をやめる |
| `negotiation/remoteMediaApplication.ts` | `associate` で owner なしの entry を返す。候補の扱いは 3.4 |
| `negotiation/bundleTopology.ts` `bundleTagOf` | 未対応 kind の member を飛ばし、残りの先頭を tag とする |
| `secureTransportManager.ts` | 3.4 の trickle candidate |

`buildAnswerSdp` は、内部 port が 0 なら既存の port 0 の分岐を通るため、`invalid kind` には到達しない [試作]。

### 3.3 試作で分かった落とし穴 [試作]

| 条件 | 対策なしの結果 | 対策後 |
| --- | --- | --- |
| 接続後、未対応 kind を BUNDLE tag にした同じ offer を再度受ける | 映像が新しい ICE transport に移り、ufrag も変わる | `bundleTagOf` の修正で、同じ transport と ufrag を維持 |
| 停止済みの映像の位置を相手が未対応 kind で再利用し、その後こちらが `addTransceiver("video")` | 838 行だけの修正では末尾に追加される | 964 行付近も直すと、同じ位置を新しい MID で再利用 |

最小の試作で成功したもの:

- 音声と DataChannel の接続。`bundlePolicy` 既定 / `max-bundle` / `disable` と、未対応 m-line が先頭 / 2 番目の組み合わせで確認。
- pranswer を経由した接続、rollback 後の通常 offer、bundle-only の未対応 m-line。
- 使用中の映像 m-line を未対応 kind に変える offer が、従来どおり `InvalidModificationError` になること。

### 3.4 BUNDLE tag が未対応 kind のときの ICE candidate

`max-bundle` の offer などでは、候補が tag の m-line にだけ載る。tag が未対応 kind の場合、最小の試作では次のとおり候補が失われた [試作]。

| 候補の渡し方 | 未対応 kind | codec 不一致で拒否した tag(現行動作) |
| --- | --- | --- |
| offer の SDP 内 | 11 個中 0 個が transport に届く | 0 個(同じく失われる) |
| `addIceCandidate()` | 0 個(例外は出ない) | 届く |

通常の ICE では相手からの check で接続できることが多いが、相手が check を始めない構成(ICE-lite など)では接続できないと考えられる [未確認]。

方針: 未対応 m-line が BUNDLE に属し、その ufrag が group の接続パラメータを決める m-line の ufrag と同じなら、SDP 内と trickle の両方で候補と end-of-candidates をその共有 transport に渡す。ufrag が違う場合(初回の `max-compat` offer など)は記録だけする。re-offer の保留中と `activatePendingRemote` の経路も同じ規則にする。

codec 不一致側で SDP 内の候補が失われるのは既存の問題である。同じ関数で自然に直せる場合だけ一緒に直し、そうでなければ別 Issue にする。

### 3.5 エラー名

| 状況 | 現在 | 変更後 |
| --- | --- | --- |
| remote answer / pranswer の kind が offer と違う | `InvalidModificationError` | `InvalidAccessError` |
| 拒否済み m-line を port 9 で受け入れる answer | `InvalidModificationError` | 変更なし |
| 使用中の m-line の kind を変える description | `InvalidModificationError` | 変更なし |
| local answer の kind を書き換えて適用 | `InvalidModificationError` | 変更なし |

Issue の「従来どおり拒否」は、拒否すること自体は保つ、と解釈した。エラー名を変えるのは、対象 WPT が remote answer に `InvalidAccessError` を求めるためである。既存テストに、該当するエラーメッセージを検査するものは見つからなかった [確認]。

## 4. 制約と注意点

- **#705 / #721 との区別**: codec 不一致では transceiver を作り `rejected` にする。未対応 kind では transceiver を作らない。後者を `pendingRejection` の仕組みに載せない。
- **audio と video の間の再利用規則は変えない**: 「停止済み位置は同じ kind だけが再利用する」は #705 の設計である。開放するのは未対応 kind の位置だけにする。同じ kind の停止位置と未対応 kind の位置が両方あるときの優先順を、テストで固定する。
- **状態変更の前に検証する**: 不正な offer は、これまでどおり signaling state、description、transport を変えずに失敗させる。
- **公開型**: `MediaDescription.kind` の型 `Kind` は任意文字列を含まず、現状も parse 時に cast している。型は広げず、追加フィールドは `@internal` にする。
- **SDP の再出力**: 未対応 m-section の `a=fmtp`、`a=rtcp-fb`、独自属性は、現状でも `remoteDescription.sdp` に残らない [確認]。今回は直さない。
- **MID のない m-line** の再交渉は本件の対象にしない。
- `packages/webrtc/AGENTS.md` の Do 6〜8 に従う。規則は実装の TSDoc に書き、テストで検証する。モジュールスコープの状態や monkey patch は使わない。

## 5. 完了条件と確認方法

### 5.1 動作

- [x] Issue の再現コード(音声 + 未対応 kind)で `setRemoteDescription` / `createAnswer` が成功する。未対応 m-line は同じ kind、proto、MID、位置で port 0 になり、BUNDLE group に含まれない。
- [x] 音声が接続して RTP が届き、DataChannel も通信できる。
- [x] 未対応 kind が末尾、先頭(BUNDLE tag)、単独、port 0、bundle-only、group 外のそれぞれで正しく拒否される。単独の場合は transceiver も transport もない。
- [x] `udp` や `TCP/MRCPv2` のような proto も、answer にそのまま残る。
- [x] `remoteDescription.sdp` の port が受信値と一致する。
- [x] 双方からの再交渉で拒否が維持され、transport の数、ICE ufrag、接続状態が変わらない。
- [x] 拒否済みの位置を、ローカルとリモートの両方が新しい MID で再利用できる。
- [x] rollback、offer の差し替え、pranswer の後に余分な transceiver や transport が残らず、次の交渉が成功する。
- [x] tag が未対応 kind でも、SDP 内と trickle の候補が共有 transport に届く。
- [x] 3.5 の各ケースが表のエラー名で拒否され、signaling state が変わらない。
- [x] 不正な rtcp-fb、fmtp、payload type の既存テストがそのまま通る。

### 5.2 テスト

- 新規の `packages/webrtc/tests/issue/985.test.ts` に上記を書く(Arrange / Act / Assert、日本語コメント)。SDP の組み立ては `705.helpers.ts` の `buildRemoteSdp` の拡張を第一候補とする。
- parse と再出力は `tests/sdp.test.ts` に追加する。
- `tests/pbt/model/wireMutations.ts` に「1 つの m-line を未対応 kind にする」書き換えを追加できるか検討する。見送る場合は PR に理由を書く。
- 実行するコマンド:
  - `cd packages/webrtc && npm run type && npm test`
  - `npm run pbt:deep -- --baseline <develop の一時 worktree>`(`0 confirmed` が条件)
  - `tools/negotiation-diff` による develop との比較(差分 0)
  - `npm run test:interop-develop`
  - ルートで `npm run type`、`npm run test:small`、`npm run doc:check`、`npm run format`

試作では、`tests/issue`、`tests/negotiation`、`tests/security`、`tests/sdp.test.ts`、交渉系の PBT など 47 ファイルが通過した(1363 passed / 3 skipped)。この実行は `buildOfferSdp` 964 行付近の修正を入れる前のもので、`npm test` 全体、`pbt:deep`、ブラウザ E2E は未実施である。

### 5.3 WPT

| ファイル | 現行 | 試作 |
| --- | --- | --- |
| `webrtc/protocol/unknown-mediatypes.html`(現在の submodule にある) | 0 / 1 | 1 / 1 |
| `webrtc/protocol/unknown-media-types-negotiation.html`(Issue が参照する版) | 0 / 7 | 7 / 7 |

- 後者は現在の submodule(`121babb3c`)に含まれない。submodule の更新は他の WPT 結果にも影響するため、別チケットを推奨する。
- [x] 本件では、後者の 7 シナリオを 5.2 の vitest に移植する。あわせて WPT の一時コピーに同ファイルを置き、`WPT_TARGET_FILTER=unknown-media npm run wpt` で 7 / 7 を確認して PR に記録する。
- [x] `npm run wpt` 全体で regression がない。
- [x] `unknown-mediatypes.html` の PASS を `wpt/baseline.json` に追加する。`packages/webrtc/AGENTS.md` の手順(全体を 10 回実行)に従う。

### 5.4 文書

- [x] `changelog.md` の Unreleased に、未対応 kind の拒否と、answer の kind 不一致のエラー名変更を記載する。
- [x] `packages/webrtc/README.md` の「Rejected, stopped and reused m-lines」に、未対応 kind では transceiver を作らないことと、位置の再利用規則を追記する。
- [x] `docs/design/705-media-rejection-and-removetrack.md` に、未対応 kind との違いを短く追記する。

## 6. 実施結果(2026-12-24)

比較対象は develop `09e274a6d`。

| 検証 | 結果 |
| --- | --- |
| `packages/webrtc` の `npm run type` / `npm test` | 成功(7456 passed / 218 skipped) |
| ルートの `type` / `type:extra` / `test:small` / import-test の `test:types` | 成功 |
| `npm run doc` | 再生成して差分なし(`doc:check` は未コミットの `doc/` を失敗扱いにするため、ハッシュの一致で確認) |
| `npm run pbt:deep -- --baseline <develop>` | `0 confirmed`、pre-existing / flaky も 0 |
| `tools/negotiation-diff` | `scenarios.ts --check` 一致。seed 1〜66 で regression 0、差分 0(最終コードでは seed 1〜22 を再実行) |
| `npm run test:interop-develop` | 160 passed / 1 failed。失敗は `first client-hello-1 lost: retransmission completes the DTLS 1.2 handshake`。develop どうしでも 5 / 5 で同じ失敗になる既存の問題 |
| `unknown-media-types-negotiation.html`(WPT の一時コピー) | 7 / 7 |
| `npm run wpt` 全体を 10 回 + 最終コードで 1 回 | すべて regression なし。`unknown-mediatypes.html` は 10 回とも PASS |
| ブラウザ E2E | 未実施 |

判断したこと:

- `wpt/baseline.json` には本件の 1 件だけを追加した。10 回すべて PASS で baseline にない subtest は他に 25 件あるが、本件と関係がないため含めていない。
- `tests/pbt/model/wireMutations.ts` への追加は見送った。初回や新しい m-line の kind を wire 上で書き換えると、answer の kind が offerer の offer と合わず必ず拒否され、モデルの「次の正常な交渉で回復する」前提を満たせない。使用中の m-line では常に拒否されるだけになる。双方で書き換える経路は `985.test.ts` で検証した。
- codec 不一致で拒否した tag の SDP 内の候補が失われる既存の問題(3.4)は直していない。re-offer の経路にも別の変更が要るため、別 Issue とする。
- 未対応 m-line が大量にある offer で処理が m-line 数の 3 乗にならないようにした(2000 個の offer と再 offer をテストで固定)。この修正の後に、7 シナリオの WPT 一時コピー、seed 23〜66、`test:small` の webrtc 以外は再実行していない。
- 位置の再利用は、同じ kind の停止位置、未対応 kind の位置の順。
