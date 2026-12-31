---
ide:
  viewer: review-document
  version: 1
  title: "cluster worker 間の UDP ポート共有の修正 (#1020)"
  dock: right
  baseCommit: "cc50fc98b360d781db7b5ed339dbb8319fc3494e"
  lineBase:
    ".": "8fc0804764a9ee058bc0e19bba3d29f8972182fa"
---
# cluster worker 間の UDP ポート共有の修正 (#1020)

## 概要

werift が `socket.bind()` に `exclusive` を指定していなかったため、`node:cluster` の worker は primary が持つ同じ UDP ハンドルを共有していました。このため受信が worker 間に分散し、1 worker で 2 本目を開くと `ERR_INTERNAL_ASSERTION` で落ちることがありました。ICE/UDP と mDNS の bind を排他的にし、`portRange` の空きポート探索は本番の socket 自身で行うようにしました。

cluster worker ではないプロセスでは `exclusive` は影響しません。ただし ②の探索方式と、ポート 0 を飛ばす変更は cluster の有無によらず効きます。

差分はベース `develop` (`cc50fc98b`) と HEAD (`8fc080476`) の比較です。実装コミットは `9299b08bb` と `fef6e1590` です。

## 全体マップ

番号は下の章に対応します。

<style>
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 660 230" role="img" aria-label="全体マップ">
<defs><marker id="ae585a8e4bd" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="10" y="20" width="190" height="46" rx="6"/><text x="20" y="39">ICE Connection</text><text x="20" y="57">UDP と .local 解決</text></g>
<g class="box" data-review-link="review-diff:packages/common/src/transport.ts:312" tabindex="0"><rect x="250" y="20" width="190" height="46" rx="6"/><text x="260" y="39">① UdpTransport</text><text x="260" y="57">transport.ts:312</text></g>
<g class="box" data-review-link="review-diff:packages/common/src/transport.ts:263" tabindex="0"><rect x="250" y="90" width="190" height="46" rx="6"/><text x="260" y="109">② portRange の探索</text><text x="260" y="127">transport.ts:263</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/dns/lookup.ts:131" tabindex="0"><rect x="250" y="160" width="190" height="46" rx="6"/><text x="260" y="179">③ MdnsLookup の socket</text><text x="260" y="197">lookup.ts:131</text></g>
<g class="box" data-review-link="review-diff:packages/common/src/network.ts:74" tabindex="0"><rect x="480" y="20" width="170" height="46" rx="6"/><text x="490" y="39">① findPort</text><text x="490" y="57">network.ts:74</text></g>
<path class="same" d="M200 36H250" marker-end="url(#ae585a8e4bd)"/>
<path class="added" d="M345 66V90" marker-end="url(#ae585a8e4bd)"/>
<path class="same" d="M200 52L250 183" marker-end="url(#ae585a8e4bd)"/>
<path class="same" d="M440 43H480" marker-end="url(#ae585a8e4bd)"/>
</svg>

## ① bind を常に排他的にする

worker ごとに専用のポートを持つようになります。

<style>
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 660 220" role="img" aria-label="① bind の Before と After">
<defs><marker id="ae291a02062" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="10" y="70" width="150" height="46" rx="6"/><text x="20" y="89">worker A / B</text><text x="20" y="107">socket.bind()</text></g>
<g class="box"><rect x="240" y="10" width="180" height="46" rx="6"/><text x="250" y="29">cluster primary</text><text x="250" y="47">ハンドルを共有</text></g>
<g class="box" data-review-link="review-diff:packages/common/src/transport.ts:312" tabindex="0"><rect x="240" y="130" width="180" height="46" rx="6"/><text x="250" y="149">① bindSocket</text><text x="250" y="167">transport.ts:312</text></g>
<g class="box"><rect x="490" y="10" width="160" height="46" rx="6"/><text x="500" y="29">同じポート</text><text x="500" y="47">受信が分散</text></g>
<g class="box"><rect x="490" y="130" width="160" height="46" rx="6"/><text x="500" y="149">worker ごとのポート</text><text x="500" y="167">自分宛てが届く</text></g>
<path class="removed" d="M90 70V33H240" marker-end="url(#ae291a02062)"/>
<path class="removed" d="M420 33H490" marker-end="url(#ae291a02062)"/>
<path class="added" d="M90 116V153H240" marker-end="url(#ae291a02062)"/>
<path class="added" d="M420 153H490" marker-end="url(#ae291a02062)"/>
<text x="100" y="26">exclusive なし</text>
<text x="100" y="172">exclusive: true</text>
<path class="same" d="M10 206H34"/><text x="40" y="210">変わらない</text><path class="removed" d="M150 206H174"/><text x="180" y="210">消えた経路</text><path class="added" d="M290 206H314"/><text x="320" y="210">足した経路</text>
</svg>

① `UdpTransport` は 1 ポート分の bind を `bindSocket()` に切り出し、ポート指定の有無によらず `exclusive: true` を付けます: [packages/common/src/transport.ts:312](review-diff:packages/common/src/transport.ts:312)。以前はポート省略時に `bind({ address })` を呼んでいました。primary が連番を付けるのは `port: 0` のときだけなので、同じ worker の 2 本目が同じキーになり、クラッシュしていました。

公開 API の `randomPort()` と `findPort()` の探索 bind も排他的にしました: [packages/common/src/network.ts:23](review-diff:packages/common/src/network.ts:23)、[packages/common/src/network.ts:74](review-diff:packages/common/src/network.ts:74)。共有 bind では、別の worker が使用中のポートも空きに見えるためです。シグネチャと戻り値の型は変わりません。

確認方法: [packages/common/tests/cluster.test.ts:65](review-file:packages/common/tests/cluster.test.ts:65) が、実際の cluster worker 2 個でポートの分離と受信先を確かめます。primary は vitest とは別プロセスで、起動処理は [packages/common/tests/cluster/harness.ts:18](review-file:packages/common/tests/cluster/harness.ts:18) です。

差分の読み順: [packages/common/src/transport.ts:286](review-diff:packages/common/src/transport.ts:286) → [packages/common/src/transport.ts:312](review-diff:packages/common/src/transport.ts:312) → [packages/common/src/network.ts:23](review-diff:packages/common/src/network.ts:23) → [packages/common/src/network.ts:74](review-diff:packages/common/src/network.ts:74)

## ② portRange は本番の socket で探索する

「空きの確認」と「確保」が 1 回の bind になります。

<style>
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 660 260" role="img" aria-label="② portRange 探索の Before と After">
<defs><marker id="ae291a12070" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box" data-review-link="review-diff:packages/common/src/transport.ts:252" tabindex="0"><rect x="10" y="80" width="150" height="46" rx="6"/><text x="20" y="99">init()</text><text x="20" y="117">transport.ts:252</text></g>
<g class="box"><rect x="220" y="10" width="190" height="46" rx="6"/><text x="230" y="29">findPort の探索 socket</text><text x="230" y="47">bind して close</text></g>
<g class="box"><rect x="460" y="10" width="190" height="46" rx="6"/><text x="470" y="29">本 socket で bind</text><text x="470" y="47">隙間に奪われうる</text></g>
<g class="box" data-review-link="review-diff:packages/common/src/transport.ts:263" tabindex="0"><rect x="220" y="150" width="190" height="46" rx="6"/><text x="230" y="169">② 範囲を順に試す</text><text x="230" y="187">transport.ts:263</text></g>
<g class="box" data-review-link="review-diff:packages/common/src/transport.ts:286" tabindex="0"><rect x="460" y="150" width="190" height="46" rx="6"/><text x="470" y="169">bindSocket</text><text x="470" y="187">transport.ts:286</text></g>
<path class="removed" d="M85 80V33H220" marker-end="url(#ae291a12070)"/>
<path class="removed" d="M410 33H460" marker-end="url(#ae291a12070)"/>
<path class="added" d="M85 126V173H220" marker-end="url(#ae291a12070)"/>
<path class="added" d="M410 163H460" marker-end="url(#ae291a12070)"/>
<path class="added" d="M460 187H410" marker-end="url(#ae291a12070)"/>
<text x="424" y="150">次へ</text>
<text x="230" y="218">全部失敗 → port not found</text>
<path class="same" d="M10 246H34"/><text x="40" y="250">変わらない</text><path class="removed" d="M150 246H174"/><text x="180" y="250">消えた経路</text><path class="added" d="M290 246H314"/><text x="320" y="250">足した経路</text>
</svg>

② `init()` は範囲の小さい番号から、同じ `this.socket` で順に bind を試します: [packages/common/src/transport.ts:263](review-diff:packages/common/src/transport.ts:263)。以前は `findPort()` の探索 socket を閉じてから bind し直していました。排他的 bind にすると、この隙間で別の worker に取られた場合に `init()` が `EADDRINUSE` で失敗します。

探索ループの扱いは次のとおりです。

- 途中の bind エラーは `onError` に流さず、次のポートへ進みます。
- `close()` された場合は探索を打ち切って reject します。
- 128 番号ごとに `setImmediate` で I/O に制御を返します。
- ポート 0 は飛ばします。OS が範囲外のポートを返すためです。`findPort()` も同じ扱いです: [packages/common/src/network.ts:64](review-diff:packages/common/src/network.ts:64)

確認方法: 読み飛ばしと close 後の再利用は [packages/common/tests/transport.test.ts:388](review-file:packages/common/tests/transport.test.ts:388)、任意の占有状態で最小の空きポートを取ることは PBT の [packages/common/tests/pbt/udpPortRange/udpPortRangeProperty.test.ts:37](review-file:packages/common/tests/pbt/udpPortRange/udpPortRangeProperty.test.ts:37) で確かめます。

差分の読み順: [packages/common/src/transport.ts:252](review-diff:packages/common/src/transport.ts:252) → [packages/common/src/transport.ts:263](review-diff:packages/common/src/transport.ts:263) → [packages/common/src/transport.ts:286](review-diff:packages/common/src/transport.ts:286)

## ③ mDNS socket も排他的に bind する

`.local` candidate の解決でも、応答の取りこぼしとクラッシュがなくなります。

<style>
.flow text{font:12px var(--review-mono);fill:currentColor}
.flow .box rect{fill:var(--review-surface);stroke:var(--review-border)}
.flow .same{stroke:var(--review-muted);fill:none}
.flow .removed{stroke:var(--review-danger);stroke-width:2;stroke-dasharray:6 4;fill:none}
.flow .added{stroke:var(--review-success);stroke-width:2;fill:none}
.flow [data-review-link]{cursor:pointer}
.flow [data-review-link]:hover rect,.flow [data-review-link]:focus rect{stroke:var(--review-accent)}
</style>
<svg class="flow" viewBox="0 0 660 220" role="img" aria-label="③ mDNS socket の Before と After">
<defs><marker id="ae291a2206d" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>
<g class="box"><rect x="10" y="70" width="170" height="46" rx="6"/><text x="20" y="89">multicast-dns</text><text x="20" y="107">bind(port, address)</text></g>
<g class="box"><rect x="250" y="10" width="180" height="46" rx="6"/><text x="260" y="29">dgram.Socket.bind</text><text x="260" y="47">共有ハンドル</text></g>
<g class="box" data-review-link="review-diff:packages/ice/src/dns/lookup.ts:131" tabindex="0"><rect x="250" y="130" width="180" height="46" rx="6"/><text x="260" y="149">③ bindingExclusively</text><text x="260" y="167">lookup.ts:131</text></g>
<g class="box"><rect x="490" y="130" width="160" height="46" rx="6"/><text x="500" y="149">dgram.Socket.bind</text><text x="500" y="167">exclusive: true</text></g>
<g class="box"><rect x="490" y="10" width="160" height="46" rx="6"/><text x="500" y="29">応答の取りこぼし</text><text x="500" y="47">またはクラッシュ</text></g>
<path class="removed" d="M95 70V33H250" marker-end="url(#ae291a2206d)"/>
<path class="removed" d="M430 33H490" marker-end="url(#ae291a2206d)"/>
<path class="added" d="M95 116V153H250" marker-end="url(#ae291a2206d)"/>
<path class="added" d="M430 153H490" marker-end="url(#ae291a2206d)"/>
<path class="same" d="M10 206H34"/><text x="40" y="210">変わらない</text><path class="removed" d="M150 206H174"/><text x="180" y="210">消えた経路</text><path class="added" d="M290 206H314"/><text x="320" y="210">足した経路</text>
</svg>

③ multicast-dns 7.2.5 は `socket.bind(port, address)` の形で呼ぶので、`exclusive` を渡せません。werift は socket をそのまま渡す代わりに、`bind` だけを差し替えた別オブジェクトを渡します: [packages/ice/src/dns/lookup.ts:131](review-diff:packages/ice/src/dns/lookup.ts:131)、渡している箇所は [packages/ice/src/dns/lookup.ts:72](review-diff:packages/ice/src/dns/lookup.ts:72)。元の socket は書き換えないので、monkey patch 禁止の規約には反しません。bind の呼び出しは multicast-dns 側に残るため、`ready` は bind 完了後に出て、失敗時は `error` になります。`reuseAddr: true` は変わらず、5353 番は複数 socket で使えます。

確認方法: bind の引数と `ready` / `error` は [packages/ice/tests/ice/mdns-bind.test.ts:22](review-file:packages/ice/tests/ice/mdns-bind.test.ts:22)、cluster での解決と 2 つの `Connection` の gather は [packages/ice/tests/ice/cluster.test.ts:34](review-file:packages/ice/tests/ice/cluster.test.ts:34) で確かめます。

差分の読み順: [packages/ice/src/dns/lookup.ts:131](review-diff:packages/ice/src/dns/lookup.ts:131) → [packages/ice/src/dns/lookup.ts:72](review-diff:packages/ice/src/dns/lookup.ts:72)

## 具体例の通し追跡

2 個の worker が `portRange: [p, p+1]` で同時に 1 本ずつ開く場合を追います。

| 段階 | 修正前 | 修正後 |
| --- | --- | --- |
| 探索 | 両 worker の探索 socket がどちらも `p` を空きと判定しうる | 各 worker の本番 socket が `p` の bind を試す (②) |
| 確保 | 両方が `p` を共有する | 片方が `p` を確保し、もう片方は `EADDRINUSE` を受けて `p+1` を確保する (①) |
| 受信 | `p` 宛てのデータグラムが 2 worker に分かれる | それぞれ自分宛てを受信する |

## 判断理由

- `exclusive` の追加だけにする案は採りませんでした。チケットの測定では、2 worker × 1 本、100 ポートの条件で 400 本中 31 本が失敗しました。
- ポートの共有を選べる公開オプションは追加していません。独立した transport の受信が別の worker に渡る構成に、正しい用途がないためです。
- `port: 0` を指定するだけでは、クラッシュは避けられても worker 間の共有が残ります。

## レビュアーが確認すべき点・リスク

- **互換性 (明示 `port`)**: cluster worker 間で同じアドレスと `port` を使うと、2 つ目は `EADDRINUSE` で reject します。以前は両方成功していました。
- **必要ポート数**: 同じ `icePortRange` を使う worker は、全 worker の合計分の範囲が必要です。足りないと、後から開いた socket の candidate が失われます。
- **ポート 0**: `UdpTransport` の `portRange: [0, 0]` と `findPort(0, 0)` は `port not found` になります。
- **探索中のエラー**: 使用中以外の bind エラーも読み飛ばすので、範囲指定では最終的に `port not found` になり、元の原因は見えません。以前の `findPort()` も同じ挙動です。
- **multicast-dns への依存**: ③のオブジェクトは socket のメソッドを列挙しています。依存指定は `^7.2.5` なので、更新版が別のメソッドを呼ぶようになると不足します。更新時は確認が必要です。
- **対象外**: `ice-server` の STUN / TURN 待受 socket は変えていません。TURN の relay socket は別チケット候補です。
- **未確認**: macOS などでの挙動と、下流アプリでのクラッシュ解消は確認していません。Bun 1.2.21 の重複は今回の変更では直りません。
- 文書の変更は [changelog.md:8](review-diff:changelog.md:8)、[changelog.md:29](review-diff:changelog.md:29)、[packages/webrtc/README.md:453](review-diff:packages/webrtc/README.md:453) です。

## 検証結果

この文書の作成時に HEAD `8fc080476`、Node.js 24.24.0 で実行した対象テストは次のとおりです。

| 対象 | 結果 |
| --- | --- |
| common: `cluster.test.ts`、`transport.test.ts`、`pbt/udpPortRange` | 61 件成功 |
| ice: `cluster.test.ts`、`mdns-bind.test.ts` | 8 件成功 |

以下はチケットの実施結果 (2026-12-31) の記録で、今回は再実行していません。

- `npm run type`、`common` と `ice` の `npm test`、`npm run test:browser --workspace packages/rtp`、`npm run test:small`、`npm run doc:check` は成功しています (Node.js 24)。
- レビュー対応前のコードでは、22.24.0 / 24.24.0 / 26.15.1 で cluster テスト 11 件が成功し、修正前の `src` では 11 件とも失敗しました。クラッシュしない 22.21.1 では、修正前は 9 件が失敗しました。
- レビュー対応後のコードでは、22.24.0 で cluster テスト 11 件、common の PBT、mDNS の bind テストが成功しています。

残作業は PR への記載 (同じエラーを再現して解消したこと、22.x での手動実行結果) です。
