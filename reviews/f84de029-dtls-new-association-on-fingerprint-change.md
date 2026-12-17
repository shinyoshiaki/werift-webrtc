---
ide:
  viewer: review-document
  version: 1
  title: "別の相手へ handover すると、同じ RTCDtlsTransport の上で DTLS 接続を張り直す（#927）"
  dock: right
  baseCommit: "51fd187efe3ffe70a8c00e35611e8adcd56c5575"
---
# 別の相手へ handover すると、同じ RTCDtlsTransport の上で DTLS 接続を張り直す

接続中の werift に、**別の証明書と別の ICE 資格情報（ufrag / pwd）を持つ相手**の answer（または offer）を渡すと、これまでは `InvalidModificationError` で拒否され、DataChannel も音声も新しい相手につながりませんでした（#927）。
今回の変更で、fingerprint と remote ICE 資格情報が**両方とも**変わったときだけ、その transport の DTLS 接続（association）を新しく張り直すようになりました。`RTCDtlsTransport` オブジェクトはそのまま残り、古い相手とのデータは新しい相手に渡りません。Chrome 159 と Firefox 159 を相手にした handover（ブラウザが古い相手の場合と、新しい相手の場合）でも動作を確認しました。

用語:
- **fingerprint**: SDP の `a=fingerprint`。相手の証明書のハッシュで、DTLS ハンドシェイクで相手を認証するときに照合する値です。
- **DTLS association**: 1 本の DTLS セッション（鍵・認証済みの相手・SCTP の土台）。RFC 8842 §3.1 は「fingerprint が変わったら新しい association を張る」と定めています。
- **handover**: 通話を保ったまま、相手を `old` から `b` へ差し替える操作です（WPT `handover-datachannel.html` が扱う手順）。

## 受け入れテスト（ここだけ見れば目的の達成を確認できます）

[packages/webrtc/tests/handover/acceptance.test.ts](review-file:packages/webrtc/tests/handover/acceptance.test.ts) の 2 件で、#927 の目的が利用者から見える形で直ったことを確かめます。3 台の werift をローカルの ICE で接続し、old は閉じないまま a を b へ handover します。

| テスト | 確認すること |
| --- | --- |
| `(caller) 5章 機能: …` | a が offer、b が answer。同じ `RTCDtlsTransport` が b の証明書で `connected` になり、b と DataChannel・RTP が通り、old の DataChannel は a と old の両方で `closed` になる |
| `(callee) 5章 機能: …` | b が offer、a が answer。確認内容は caller と同じ |

実行は `cd packages/webrtc && npx vitest run tests/handover/acceptance.test.ts` で約 1 秒です。10 回連続で成功しました。判定を従来どおりにする、旧 SCTP を作り直さない、旧経路を retire しない、SRTP 鍵を作り直さない、新しい association の `start()` を許さない、の 5 か所をそれぞれ壊すと、2 件とも失敗します（詳細はチケットの 6 章）。

## 例: a が old から b へ乗り換える

`a` は `old` と音声 + DataChannel で接続済みです。`a` が ICE restart 付きの offer を作り、それに**別の PC `b`** が answer を返します。`b` の answer には `b` の証明書の fingerprint と `b` の ufrag が入っています。この answer を `a.setRemoteDescription()` に渡したところから、修正前と修正後を比べます。

<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;font-family:var(--review-font)">
<svg viewBox="0 0 340 470" width="100%" role="img" aria-label="修正前: 検証で拒否され old のまま">
<text x="170" y="18" text-anchor="middle" font-size="15" font-weight="bold" fill="var(--review-danger)">修正前</text>
<g fill="none" stroke-width="1.5">
<rect x="20" y="30" width="300" height="44" rx="6" stroke="var(--review-border)"/>
<rect x="20" y="96" width="300" height="56" rx="6" stroke="var(--review-danger)" stroke-width="2.5"/>
<rect x="20" y="174" width="300" height="44" rx="6" stroke="var(--review-danger)" stroke-width="2.5"/>
<rect x="20" y="240" width="300" height="56" rx="6" stroke="var(--review-border)" stroke-dasharray="4 3"/>
<rect x="20" y="318" width="300" height="56" rx="6" stroke="var(--review-danger)"/>
<rect x="20" y="396" width="300" height="56" rx="6" stroke="var(--review-danger)"/>
</g>
<g stroke="var(--review-muted)"><line x1="170" y1="74" x2="170" y2="96"/><line x1="170" y1="152" x2="170" y2="174"/></g>
<g font-size="12" text-anchor="middle" fill="var(--review-fg)">
<text x="170" y="50">a.setRemoteDescription(answer of b)</text><text x="170" y="66" fill="var(--review-muted)">fingerprint も ufrag も b のもの</text>
<text x="170" y="116">DescriptionValidation</text><text x="170" y="132" fill="var(--review-danger)">接続中の transport で fingerprint が違う</text><text x="170" y="146" fill="var(--review-danger)">→ ICE を見ずに一律で拒否</text>
<text x="170" y="201" fill="var(--review-danger)" font-weight="bold">throw InvalidModificationError</text>
<text x="170" y="262" fill="var(--review-muted)">ICE・DTLS・SCTP は何も変わらない</text><text x="170" y="280" fill="var(--review-muted)">signalingState は have-local-offer のまま</text>
<text x="170" y="340" fill="var(--review-danger)">b の candidate は ufrag が合わず</text><text x="170" y="358" fill="var(--review-danger)">ICE も b につながらない</text>
<text x="170" y="418" fill="var(--review-danger)">a と b の DataChannel は開かない</text><text x="170" y="436" fill="var(--review-danger)">old の DataChannel も閉じない</text>
</g>
</svg>
<svg viewBox="0 0 340 470" width="100%" role="img" aria-label="修正後: newAssociation と判定し、commit で張り直す">
<text x="170" y="18" text-anchor="middle" font-size="15" font-weight="bold" fill="var(--review-success)">修正後</text>
<g fill="none" stroke-width="1.5">
<rect x="20" y="30" width="300" height="44" rx="6" stroke="var(--review-border)"/>
<rect x="20" y="96" width="300" height="56" rx="6" stroke="var(--review-success)" stroke-width="2.5"/>
<rect x="20" y="174" width="300" height="44" rx="6" stroke="var(--review-accent)" stroke-width="2"/>
<rect x="20" y="240" width="300" height="56" rx="6" stroke="var(--review-accent)" stroke-width="2"/>
<rect x="20" y="318" width="300" height="56" rx="6" stroke="var(--review-accent)" stroke-width="2"/>
<rect x="20" y="396" width="300" height="56" rx="6" stroke="var(--review-success)" stroke-width="2.5"/>
</g>
<g stroke="var(--review-muted)"><line x1="170" y1="74" x2="170" y2="96"/><line x1="170" y1="152" x2="170" y2="174"/><line x1="170" y1="218" x2="170" y2="240"/><line x1="170" y1="296" x2="170" y2="318"/><line x1="170" y1="374" x2="170" y2="396"/></g>
<g font-size="12" text-anchor="middle" fill="var(--review-fg)">
<text x="170" y="50">a.setRemoteDescription(answer of b)</text><text x="170" y="66" fill="var(--review-muted)">fingerprint も ufrag も b のもの</text>
<text x="170" y="116">DescriptionValidation.planDtlsAssociations</text><text x="170" y="132" fill="var(--review-success)">fingerprint と ICE が両方変わった</text><text x="170" y="146" fill="var(--review-success)">→ newAssociation（transport ごとに 1 回だけ判定）</text>
<text x="170" y="194">commit: pinAssociationPath()</text><text x="170" y="210" fill="var(--review-muted)">old への経路を固定してから ICE を b の世代へ</text>
<text x="170" y="260">retireAssociationPath() → SCTP ABORT</text><text x="170" y="276" fill="var(--review-muted)">old の受信を止め、ABORT は旧 sctp-port で old へ</text><text x="170" y="290" fill="var(--review-muted)">old / a の DataChannel は close</text>
<text x="170" y="338">beginNewAssociation(b の fingerprint)</text><text x="170" y="354" fill="var(--review-muted)">old へ close_notify、鍵と認証を捨てる</text><text x="170" y="368" fill="var(--review-muted)">state: connected → connecting</text>
<text x="170" y="418" fill="var(--review-success)">applyDeferredRemoteSctp() → b と handshake</text><text x="170" y="436" fill="var(--review-success)">connected、新しい DataChannel が開く</text>
</g>
</svg>
</div>
<div style="font-family:var(--review-font);font-size:12px;color:var(--review-muted);margin-top:4px">
<span style="color:var(--review-danger)">■</span> 問題の箇所　<span style="color:var(--review-success)">■</span> 修正で結果が変わる箇所　<span style="color:var(--review-accent)">■</span> 新しく増えた commit 内の手順　<span style="color:var(--review-border)">■</span> 変わらない部分<br>
2 段目の検証で分かれます。修正前は ICE 資格情報を見ずに拒否していました。修正後は ICE も変わっていれば別の相手とみなし、commit で順番に張り直します。
</div>

修正前に拒否していたのは、検証の「接続中に fingerprint が変わった」という条件です。この条件は ICE 資格情報を見ていませんでした。そのため、同じ相手が改ざんされた fingerprint を送ってきた場合と、別の相手へ乗り換えた場合を区別できませんでした。
修正後は、transport ごとに 3 つの判定（`reuse` = 今の接続を使う / `newAssociation` = 張り直す / `reject` = 拒否する）のどれかを返す関数で決めます。張り直すのは ICE も同時に変わったときだけです。

- 判定の本体: [packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:53](review-file:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:53)。fingerprint と ICE が両方変わったら `newAssociation` を返すのは [dtlsAssociationPlan.ts:105](review-file:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:105) です。
- 検証で各 m-line を判定し、張り直す transport の集合を返す処理: [packages/webrtc/src/negotiation/descriptionValidation.ts:186](review-file:packages/webrtc/src/negotiation/descriptionValidation.ts:186)。差分は [descriptionValidation.ts](review-diff:packages/webrtc/src/negotiation/descriptionValidation.ts:186) で見られます。
- 検証の結果をそのまま staging に渡す箇所（判定は 1 回だけで、検証と適用で結論が食い違わない）: [packages/webrtc/src/peerConnection.ts:2348](review-file:packages/webrtc/src/peerConnection.ts:2348) と [peerConnection.ts:2430](review-file:packages/webrtc/src/peerConnection.ts:2430)

## 張り直しの順序と理由

commit 内の各手順は、**古い相手宛ての後始末を古い経路で送り終えてから、新しい相手に切り替える**ための順番です。

```mermaid
sequenceDiagram
  participant old
  participant a
  participant b
  Note over a: setRemoteDescription(answer of b) の commit
  a->>a: pinAssociationPath()（ICE の selected pair を記録）
  a->>a: ICE の remote 資格情報を b のものへ
  a->>a: retireAssociationPath()（old から受信しない）
  a->>old: SCTP ABORT（旧 sctp-port）
  a->>old: DTLS close_notify（beginNewAssociation）
  a->>a: state = connecting、鍵と認証済み証明書を破棄
  a->>a: applyDeferredRemoteSctp()（b の sctp-port を適用）
  a->>b: DTLS handshake（b の fingerprint で検証）
  b-->>a: connected → SCTP 開始 → DataChannel open
```

1. **ICE を切り替える前に経路を固定する**（`pinAssociationPath`）。ICE の世代が変わると selected pair が消えます。そうなると、old 宛ての ABORT や close_notify を送る経路がなくなります。[packages/webrtc/src/transport/dtls.ts:546](review-file:packages/webrtc/src/transport/dtls.ts:546)
2. **old からの受信を止めてから SCTP を終わらせる**（`retireAssociationPath` → `resetForNewDtlsAssociation`）。ABORT は old が知っている旧 `sctp-port` で送ります。b の新しい `sctp-port` は commit の最後まで保留するので、ABORT が新しい port で送られることはありません。[packages/webrtc/src/negotiation/remoteMediaApplication.ts:561](review-file:packages/webrtc/src/negotiation/remoteMediaApplication.ts:561)、[packages/webrtc/src/sctpManager.ts:453](review-file:packages/webrtc/src/sctpManager.ts:453)、保留の仕組みは [packages/webrtc/src/sctpManager.ts:488](review-file:packages/webrtc/src/sctpManager.ts:488)
3. **SCTP の停止が失敗しても張り直す**。`try { reset } finally { beginNewAssociation }` という形にしています。古い SCTP の停止に失敗した場合は、古い DataChannel を閉じてから新しい association を結び付けます。[packages/webrtc/src/transport/sctp.ts:297](review-file:packages/webrtc/src/transport/sctp.ts:297)
4. **古い DTLS を捨てる**（`beginNewAssociation`）。進行中のハンドシェイクを無効にし、old に close_notify を送ってからソケットを閉じます。SRTP 鍵と、認証前に溜めていた受信レコードも破棄します。古いハンドシェイクの続きが新しい接続を connected にすることはありません。[packages/webrtc/src/transport/dtls.ts:588](review-file:packages/webrtc/src/transport/dtls.ts:588)
5. **最後に b の SCTP パラメータを適用する**（`applyDeferredRemoteSctp`）。適用に失敗した場合は、保留していた値を捨てます（`discardDeferredRemoteSctp`）。次の description に古い保留が混ざることはありません。[packages/webrtc/src/peerConnection.ts:2467](review-file:packages/webrtc/src/peerConnection.ts:2467)、[peerConnection.ts:2529](review-file:packages/webrtc/src/peerConnection.ts:2529)

切り替えた後は、old がまだ古い selected pair に送ってくる RTP / RTCP を、新しい association に渡しません。初回接続のときだけ古い pair からの受信を許すため、条件を `associationNumber === 0` にしています（[packages/webrtc/src/transport/dtls.ts:1087](review-file:packages/webrtc/src/transport/dtls.ts:1087)）。SPED（ICE の binding に DTLS を載せる方式）でも、古いセッションを止めてから新しい SPED ハンドシェイクを始めます（[packages/webrtc/src/transport/dtls.ts:1127](review-file:packages/webrtc/src/transport/dtls.ts:1127)）。

## どんな description を張り直し、どれを拒否するか

| 届いた description | 判定 | 理由 |
| --- | --- | --- |
| offer / answer で fingerprint と ICE 資格情報が両方変わった | **newAssociation** | 別の相手と区別できる（RFC 8842 §3.1） |
| fingerprint は同じで ICE だけ変わった（同じ相手の ICE restart） | reuse | 接続は保つ（従来どおり） |
| fingerprint は同じで ICE と DTLS の role（setup）が変わった offer / answer | **newAssociation** | role が変わったら新しい association が必要（RFC 8842 §3.1） |
| fingerprint だけ変わり、ICE は同じ | reject | 同じ経路で認証先だけ差し替えると改ざんと見分けられない |
| pranswer で fingerprint が変わった（ICE が変わっていても） | reject | 暫定の answer では張り直さない。最終 answer で張り直す |
| `a=fingerprint` がない、または未対応のハッシュだけ | reject | 新しい相手を認証できない |
| BUNDLE の非 tag メンバーの fingerprint が tag と違う | reject | 1 つの transport に 2 つの認証先は持てない |
| BUNDLE から外れて別の transport に移る m-line | 共有 transport は reuse | その m-line は共有中の接続を記述していない |

判定表の各行は [packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:66](review-file:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:66) から [dtlsAssociationPlan.ts:126](review-file:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:126) までの分岐に対応します。role 変更の判定は [dtlsAssociationPlan.ts:133](review-file:packages/webrtc/src/negotiation/dtlsAssociationPlan.ts:133)、BUNDLE メンバーの照合は [packages/webrtc/src/negotiation/descriptionValidation.ts:231](review-file:packages/webrtc/src/negotiation/descriptionValidation.ts:231) です。拒否されたときは、それまでの接続が connected のまま残ります。

## 挙動が変わらない例

- **同じ相手の ICE restart**: fingerprint が同じなので `reuse` になり、DTLS も SCTP も DataChannel もそのまま続きます。
- **同じ証明書を使い回す相手への handover**（`certificateScope: "process"` などで証明書を共有している場合）: SDP からは同じ相手の ICE restart と区別できません（tls-id がないため）。role が変わらなければ接続を保ちます。
- **BUNDLE を分けて m-line を別 transport へ移す offer**: 共有している transport の接続は張り直しません。

## 利用者から見える変化

- 張り直し中（`connecting`）の `RTCDtlsTransport.getRemoteCertificates()` は空配列を返します。新しい相手と connected になると、相手の証明書を返します（[packages/webrtc/src/transport/dtls.ts:468](review-file:packages/webrtc/src/transport/dtls.ts:468)）。
- 相手から announce された DataChannel の `open` イベントは、同期的に発火せず task として発火します（`setReadyStateFromRemote`、[packages/webrtc/src/transport/sctp.ts:819](review-file:packages/webrtc/src/transport/sctp.ts:819)）。
- 初回ハンドシェイクがまだ `connecting` の間に届いた、fingerprint を変える pranswer は拒否します。
- `RTCSctpTransport.resetAssociation()` は、古い association の停止に失敗しても reject しなくなりました。古い DataChannel を閉じて新しい association を結び付けます。`changelog.md` に Behavior change として記載しています。
- 判定表は `docs/browser-api-compatibility.md` にも載せました。

## 途中で失敗・中断したとき

- **新しい相手の証明書が fingerprint と合わない**: transport は `failed` になります。古い相手に戻ることはありません。
- **張り直し中に `close()` された**: 新しい association はつながらず、ハンドシェイクも再開しません。
- **張り直した answer の適用が途中で失敗した**: 保留していた `sctp-port` を捨てます。次の description に持ち越されることはありません。

これらはすべて [packages/webrtc/tests/issue/927.test.ts](review-file:packages/webrtc/tests/issue/927.test.ts:724) にテストがあります（724 行目以降）。

## 実ブラウザとの handover

ブラウザ側の扱いを確かめるため、Chrome / Firefox の E2E テストに handover のシナリオを 2 つ追加しました。ブラウザが古い相手になる場合と、新しい相手になる場合です。

```mermaid
flowchart LR
  subgraph S1["datachannel_handover_from_browser（ブラウザ = 古い相手）"]
    direction LR
    B1["ブラウザ"] -- "① 接続済み" --- A1["werift a"]
    A1 -- "② handover" --> W1["werift b（別の証明書）"]
    A1 -. "SCTP ABORT / close_notify" .-> B1
  end
  subgraph S2["datachannel_handover_to_browser（ブラウザ = 新しい相手）"]
    direction LR
    O2["werift old（別の証明書）"] -- "① 接続済み" --- A2["werift a"]
    A2 -- "② handover" --> B2["ブラウザ"]
    A2 -. "SCTP ABORT / close_notify" .-> O2
  end
```

- **ブラウザが古い相手**: werift `a` がブラウザと接続した後、別の証明書を持つ werift `b` へ乗り換えます。ブラウザ側の DataChannel と `RTCDtlsTransport` は、5 秒以内に `closed` になります。ICE の consent（相手が応答し続けているかの確認）が切れるまでの約 30 秒を待たずに閉じるので、ブラウザは werift が送る SCTP ABORT と close_notify を受け取って閉じたと言えます。`a` は `b` と新しい DataChannel でメッセージをやり取りでき、`getRemoteCertificates()` は `b` の証明書を返します。
- **ブラウザが新しい相手**: werift `a` が werift `old` と接続した後、ICE restart の offer をブラウザに渡し、ブラウザの answer で乗り換えます。ブラウザは新しい DataChannel で `a` からのメッセージを受け取ります。`old` の DataChannel と DTLS は閉じます。`a` の `getRemoteCertificates()` は、ブラウザの answer にある fingerprint と一致します。

テストは [e2e/tests/datachannel/handover.test.ts:14](review-file:e2e/tests/datachannel/handover.test.ts:14)（ブラウザ = 古い相手）と [handover.test.ts:55](review-file:e2e/tests/datachannel/handover.test.ts:55)（ブラウザ = 新しい相手）です。werift 側の手順は [e2e/server/handler/datachannel/handover.ts:96](review-file:e2e/server/handler/datachannel/handover.ts:96)（`b` への乗り換え）と [handover.ts:154](review-file:e2e/server/handler/datachannel/handover.ts:154)（ブラウザの answer の適用）にあります。ブラウザの ICE candidate は answer を適用するまで保留します。それまでの `a` は `old` の ICE 資格情報しか知らないためです。

同じテストを修正前の develop（`ecbb58778`）で実行すると、2 件とも元の #927 のエラー（`InvalidModificationError: Changing the fingerprint of a connected DTLS association is unsupported`）で失敗します。このテストは今回の修正がないと通りません。

## WPT `getRemoteCertificates.html` の失敗は、テスト実行環境の realm の違いが原因でした

前回「原因未調査」としていた失敗は、werift の不具合ではありませんでした。WPT のテストコードは Node の `vm` で作った別の realm（グローバルオブジェクトの組。`ArrayBuffer` などのコンストラクタも realm ごとに別物）で動きます。werift が返す `ArrayBuffer` は Node 本体の realm のものなので、テスト側の `cert instanceof ArrayBuffer` が false になっていました。WPT ランナーの sandbox に Node 本体の `ArrayBuffer` と型付き配列を渡すように直しました。

<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;font-family:var(--review-font)">
<svg viewBox="0 0 330 250" width="100%" role="img" aria-label="修正前: realm が違い instanceof が false">
<text x="165" y="18" text-anchor="middle" font-size="15" font-weight="bold" fill="var(--review-danger)">修正前</text>
<g fill="none" stroke-width="1.5">
<rect x="15" y="30" width="300" height="46" rx="6" stroke="var(--review-border)"/>
<rect x="15" y="98" width="300" height="56" rx="6" stroke="var(--review-danger)" stroke-width="2.5"/>
<rect x="15" y="176" width="300" height="56" rx="6" stroke="var(--review-danger)" stroke-width="2.5"/>
</g>
<g stroke="var(--review-muted)"><line x1="165" y1="76" x2="165" y2="98"/><line x1="165" y1="154" x2="165" y2="176"/></g>
<g font-size="12" text-anchor="middle" fill="var(--review-fg)">
<text x="165" y="50">werift: getRemoteCertificates()</text><text x="165" y="66" fill="var(--review-muted)">Node 本体の realm の ArrayBuffer を返す</text>
<text x="165" y="118">WPT sandbox（vm.createContext）</text><text x="165" y="134" fill="var(--review-danger)">ArrayBuffer を渡していない</text><text x="165" y="148" fill="var(--review-danger)">→ vm 側の別の ArrayBuffer が使われる</text>
<text x="165" y="198" fill="var(--review-danger)">cert instanceof ArrayBuffer → false</text><text x="165" y="216" fill="var(--review-danger)" font-weight="bold">FAIL</text>
</g>
</svg>
<svg viewBox="0 0 330 250" width="100%" role="img" aria-label="修正後: 同じ realm の ArrayBuffer で instanceof が true">
<text x="165" y="18" text-anchor="middle" font-size="15" font-weight="bold" fill="var(--review-success)">修正後</text>
<g fill="none" stroke-width="1.5">
<rect x="15" y="30" width="300" height="46" rx="6" stroke="var(--review-border)"/>
<rect x="15" y="98" width="300" height="56" rx="6" stroke="var(--review-accent)" stroke-width="2.5"/>
<rect x="15" y="176" width="300" height="56" rx="6" stroke="var(--review-success)" stroke-width="2.5"/>
</g>
<g stroke="var(--review-muted)"><line x1="165" y1="76" x2="165" y2="98"/><line x1="165" y1="154" x2="165" y2="176"/></g>
<g font-size="12" text-anchor="middle" fill="var(--review-fg)">
<text x="165" y="50">werift: getRemoteCertificates()</text><text x="165" y="66" fill="var(--review-muted)">Node 本体の realm の ArrayBuffer を返す</text>
<text x="165" y="118">WPT sandbox（vm.createContext）</text><text x="165" y="134" fill="var(--review-accent)">HOST_BINARY_DATA_GLOBALS を渡す</text><text x="165" y="148" fill="var(--review-accent)">→ ArrayBuffer・型付き配列が Node 本体と同じ</text>
<text x="165" y="198" fill="var(--review-success)">cert instanceof ArrayBuffer → true</text><text x="165" y="216" fill="var(--review-success)" font-weight="bold">PASS</text>
</g>
</svg>
</div>
<div style="font-family:var(--review-font);font-size:12px;color:var(--review-muted);margin-top:4px">
<span style="color:var(--review-danger)">■</span> 問題の箇所　<span style="color:var(--review-accent)">■</span> 変更箇所　<span style="color:var(--review-success)">■</span> 修正後の結果　<span style="color:var(--review-border)">■</span> 変わらない部分<br>
werift が返す値は同じです。結果が分かれるのは、テスト側の <code>ArrayBuffer</code> がどの realm のものかという点だけです。
</div>

- sandbox に渡すコンストラクタの一覧: [packages/webrtc/tools/wpt-runner/runner.ts:565](review-file:packages/webrtc/tools/wpt-runner/runner.ts:565)。sandbox に展開している箇所は [runner.ts:598](review-file:packages/webrtc/tools/wpt-runner/runner.ts:598) です。差分は [runner.ts](review-diff:packages/webrtc/tools/wpt-runner/runner.ts:565) で見られます。
- develop で同じ subtest を 5 回実行すると、5 回とも `getRemoteCertificates is not a function` で失敗しました。develop にはこのメソッドがまだなかったためで、今回の変更による回帰ではありません。
- 修正後は 10 回の full run すべてで PASS したので、baseline に追加しました（[packages/webrtc/wpt/baseline.json:827](review-file:packages/webrtc/wpt/baseline.json:827)）。sandbox の修正を戻すと、この subtest が回帰として検出されます。
- 同じ sandbox は `RTCDataChannel-send.html` など他の WPT ファイルでも使われます。修正前後を 6 回ずつ交互に full run したところ、結果が一貫して変わった subtest は `getRemoteCertificates` だけでした。glare や rollback の subtest は修正の有無にかかわらず結果が揺れていて、baseline にも入っていません。

## 検証結果

実行した結果とコードを読んで確認した内容を分けて書きます。すべて `ticket queue-command` で実行しました。

**前回の検証**（`14afce2e3` に当時の未コミット変更を足した状態）。そのあと CI 修正の 2 コミットで内部 API を分割しました（`setReadyStateFromRemote`、`buildAnswerSdpForAssociation`）。動作が変わらないことはコードを読んで確認しました。

| 試した条件 | 期待した結果 | 実際の結果 |
| --- | --- | --- |
| `packages/webrtc` の `npm test`（#927 の回帰テストを含む） | 全件成功 | 198 files、6144 passed / 218 skipped |
| `npm run type`、`npm run test:types --workspace import-test` | 型エラーなし | どちらも exit 0 |
| `npm run pbt:deep` 9 suites（判定関数の PBT `dtlsAssociationPlan` 300 件、再交渉シナリオ 2165 件、leak 655 件などを develop `9e3a91b34` と比較） | branch だけの失敗 0 | 9 suites すべてで確定失敗 0 |
| `npm run wpt` 10 回 | 回帰 0、`handover-datachannel.html` が PASS | 10 回とも exit 0、REGRESSION 0、handover-datachannel は毎回 PASS 1 / FAIL 0 |
| `npm run doc` を 2 回実行 | 生成物が一致 | ハッシュ一致 |

**今回の検証**（`f4d36a70d` に、E2E テスト追加と WPT ランナー修正の未コミット変更を足した状態。この変更はその後 `354bdaab4` としてコミットされています）

| 試した条件 | 期待した結果 | 実際の結果 |
| --- | --- | --- |
| 新しい E2E ファイルだけを Chrome 159 で 10 回実行（リトライなし） | 2 件とも成功 | 10 回とも 2 passed |
| 同じファイルを Firefox 159 で実行（`firefox:ci`、記録はリポジトリ外） | 2 件とも成功 | 2 passed |
| 同じテストを develop `ecbb58778` で実行 | 2 件とも失敗（修正がないと通らないことの確認） | 2 failed。サーバー側のログに `InvalidModificationError` |
| `npm run e2e`（Chrome の全 E2E と DTLS suite） | 全件成功 | Chrome 32 files / 90 tests、DTLS 4 files / 43 tests がすべて passed |
| WPT `getRemoteCertificates.html` だけを branch と develop で 5 回ずつ実行 | 失敗の原因を切り分ける | branch は `instanceof ArrayBuffer` で、develop は `is not a function` で毎回失敗 |
| WPT の full run を修正前後で 6 回ずつ交互に実行 | 修正で変わるのは `getRemoteCertificates` だけ | `getRemoteCertificates` は修正後 6/6、修正前 0/6 で PASS。12 回とも REGRESSION 0 |
| 修正後の WPT full run を計 10 回 | 毎回 PASS、回帰 0 | 10 回とも PASS、REGRESSION 0 |
| ルートの `npm run type`、`e2e` の `npm run type`、変更ファイルの biome、`git diff --check` | 問題なし | すべて exit 0。biome の修正もなし |

`handover-datachannel.html` の PASS は [packages/webrtc/wpt/baseline.json:143](review-file:packages/webrtc/wpt/baseline.json:143) にあります。代表的な回帰テストは [packages/webrtc/tests/issue/927.test.ts:53](review-file:packages/webrtc/tests/issue/927.test.ts:53) の handover マトリクスです（向き × DTLS role × bundlePolicy）。判定関数の性質テストは [packages/webrtc/tests/pbt/dtlsAssociationPlan/dtlsAssociationPlanProperty.test.ts](review-file:packages/webrtc/tests/pbt/dtlsAssociationPlan/dtlsAssociationPlanProperty.test.ts) です。

## 残るリスク

- **今回の変更のあとに develop をマージした HEAD `31c809347` では、テストを再実行していません。** マージで入った develop の変更（CI の並列実行とテスト設定）は werift の `src` に触れていません。CI の結果で確認できます。
- **`npm run test:small` と `pbt:deep` は今回再実行していません。** 今回の変更は E2E テストと WPT ランナーだけで、werift の `src` を変えていないためです。
- **Firefox の E2E は、新しいファイルの 1 回だけです。** 全 Firefox suite は、PR の CI の `firefox-e2e` ジョブで実行されます。
- **`npm run doc:check` は未実施です**（未コミットの doc 変更があると必ず失敗するため）。代わりに `npm run doc` を 2 回実行し、生成物のハッシュが一致することを確認しました。
- 同じ証明書を使い回す相手へ handover して role も変わらない場合は、仕様上 ICE restart と区別できません。張り直さずに接続を保ちます。これは意図した動作で、`docs/browser-api-compatibility.md` に書いています。
