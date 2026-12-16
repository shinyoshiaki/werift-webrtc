---
ide:
  viewer: review-document
  version: 1
  title: "固定100ms待機をやめても、先に届いたClientHelloを保持するので再送待ちは起きない"
  dock: right
  baseCommit: "e2415859dd48ef4cc028a708e38e300e40cb9836"
---
# 固定 100ms 待機をやめても、先に届いた ClientHello を保持するので再送待ちは起きない

通常（非 SPED）の DTLS クライアントは、ICE が connected になっても 100ms 待ってから ClientHello を送っていました。ローカル同士の接続ではこの待機が DataChannel の開通時間の大半を占めていました（[#926](https://github.com/shinyoshiaki/werift-webrtc/issues/926)）。この変更で待機を削除し、クライアントは ICE connected 直後に送信します。
待機を外すだけだと、サーバー側の DTLS ソケットが作られる前に ClientHello が届いて捨てられ、クライアントの再送（初期 RTO 400ms）まで待つ外れ値が出ます。そこで、サーバー役になり得る側が最初の ClientHello を限定的に保持し、サーバーソケット作成の直後に同期的に注入するようにしました。libwebrtc の `cached_client_hello_` と同じ考え方です。

## 同じ入力で Before / After を追う

入力は「クライアント側の ICE がサーバー側より先に connected になり、ClientHello が先に届く」ケースです。

<div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;font:13px/1.5 sans-serif">
<svg viewBox="0 0 420 330" xmlns="http://www.w3.org/2000/svg" style="width:100%;background:#fafafa;border:1px solid #ccc;border-radius:6px">
<text x="10" y="20" font-weight="bold" font-size="14">Before（待機だけ除いた場合）</text>
<text x="40" y="48" font-size="12">DTLS client</text><text x="300" y="48" font-size="12">DTLS server 側</text>
<line x1="70" y1="56" x2="70" y2="310" stroke="#888"/><line x1="340" y1="56" x2="340" y2="310" stroke="#888"/>
<rect x="20" y="64" width="100" height="24" fill="#e8e8e8"/><text x="26" y="80" font-size="11">ICE connected</text>
<line x1="70" y1="110" x2="330" y2="125" stroke="#c62828" stroke-width="2"/>
<text x="90" y="104" font-size="11" fill="#c62828">ClientHello #1</text>
<rect x="250" y="130" width="180" height="40" fill="#ffebee" stroke="#c62828"/>
<text x="256" y="146" font-size="11" fill="#c62828">DtlsServer 未作成</text><text x="256" y="162" font-size="11" fill="#c62828">→ datagram を破棄</text>
<rect x="250" y="184" width="150" height="24" fill="#e8e8e8"/><text x="256" y="200" font-size="11">startSerial で server 作成</text>
<text x="30" y="250" font-size="11" fill="#c62828">RTO 400ms 待ち（約 1/50 で約 540ms）</text>
<line x1="70" y1="262" x2="330" y2="276" stroke="#c62828" stroke-dasharray="4"/>
<text x="90" y="258" font-size="11" fill="#c62828">ClientHello #2（再送）</text>
</svg>
<svg viewBox="0 0 420 330" xmlns="http://www.w3.org/2000/svg" style="width:100%;background:#fafafa;border:1px solid #ccc;border-radius:6px">
<text x="10" y="20" font-weight="bold" font-size="14">After（この変更）</text>
<text x="40" y="48" font-size="12">DTLS client</text><text x="300" y="48" font-size="12">DTLS server 側</text>
<line x1="70" y1="56" x2="70" y2="310" stroke="#888"/><line x1="340" y1="56" x2="340" y2="310" stroke="#888"/>
<rect x="20" y="64" width="100" height="24" fill="#e8e8e8"/><text x="26" y="80" font-size="11">ICE connected</text>
<line x1="70" y1="110" x2="330" y2="125" stroke="#2e7d32" stroke-width="2"/>
<text x="90" y="104" font-size="11" fill="#2e7d32">ClientHello #1</text>
<rect x="250" y="130" width="170" height="40" fill="#e8f5e9" stroke="#2e7d32"/>
<text x="256" y="146" font-size="11" fill="#2e7d32">EarlyClientHelloCache</text><text x="256" y="162" font-size="11" fill="#2e7d32">holdEarlyClientHello で保持</text>
<rect x="250" y="184" width="160" height="24" fill="#e8e8e8"/><text x="256" y="200" font-size="11">startSerial で server 作成</text>
<rect x="230" y="222" width="190" height="40" fill="#e8f5e9" stroke="#2e7d32"/>
<text x="236" y="238" font-size="11" fill="#2e7d32">drain → injectEarlyDatagram</text><text x="236" y="254" font-size="11" fill="#2e7d32">（同期、await なし）</text>
<text x="30" y="290" font-size="11" fill="#2e7d32">再送を待たずに handshake 継続</text>
</svg>
</div>

凡例: 赤は ClientHello が失われて再送待ちになる経路、緑は保持して注入する新しい経路、灰色は変わらない処理です。分かれ目は、サーバーソケット作成前に届いた datagram を捨てるか保持するかの 1 点です。

## 主要変更

### 1. 固定待機の削除

`startSerial` から `await setTimeout(100)` と、それに必要だった async executor を取り除きました。クライアントはソケット作成直後に `connect()` を呼びます。[packages/webrtc/src/transport/dtls.ts:906](review-diff:packages/webrtc/src/transport/dtls.ts:906) の差分で確認できます。

### 2. 早着 ClientHello のキャッシュ

新規ファイル [packages/webrtc/src/transport/dtls-early-handshake.ts:113](review-file:packages/webrtc/src/transport/dtls-early-handshake.ts:113) の `EarlyClientHelloCache` がインスタンスのフィールドとして保持します（モジュール状態は持ちません）。

- 受理条件は [offer](review-file:packages/webrtc/src/transport/dtls-early-handshake.ts:142) にあります。epoch 0 の handshake レコードで先頭が ClientHello であること（[isClientHelloDatagram](review-file:packages/webrtc/src/transport/dtls-early-handshake.ts:42)）、`allowsAuthenticatedDtlsDelivery` を満たすこと、`fromPreviousSelectedPair` でないことです。認証や 5-tuple の検証は緩めていません。
- 上限は 4 datagram、16 KiB、保持 5 秒です。超過分は新しい側を捨てて統計に数えます。再送（record sequence 以外が同一）は二重に保持しません。
- 注入側の [drain](review-file:packages/webrtc/src/transport/dtls-early-handshake.ts:186) は、注入時に pair の認証を読み直し、pair が checklist に残っているかも確認します。古い世代や消えた pair の datagram は捨てます。

### 3. RTCDtlsTransport への組み込み

- 保持の入口は [holdEarlyClientHello](review-file:packages/webrtc/src/transport/dtls.ts:1259) です。SPED でないこと、ソケット未作成、role が `client` でないことが条件です。
- 注入は [startSerial](review-file:packages/webrtc/src/transport/dtls.ts:906) の中で、サーバーソケットが受信経路を取った直後に同期的に行います。以後の通常 datagram は保持分の後ろに続きます。
- 破棄は次のとおりです。role が client になったとき（[role setter](review-diff:packages/webrtc/src/transport/dtls.ts:417)）、ICE generation が変わったとき、client として開始したとき、SPED 開始時、closed / failed になったときです。

### 4. IceTransport の注入点

[packages/webrtc/src/transport/dtls-ice-transport.ts:55](review-diff:packages/webrtc/src/transport/dtls-ice-transport.ts:55) に `@internal` の `injectEarlyDatagram` を追加しました。通常の受信と同じ判定（`deliverAuthenticated`）を通すため、monkey-patch は使っていません。受信側の判定ロジックは共通化しただけで、`fromPreviousSelectedPair` の扱いも従来のままです。

### 5. テスト・周辺

- 新規 [packages/webrtc/tests/issue/926.test.ts](review-file:packages/webrtc/tests/issue/926.test.ts)（と `926.helpers.ts`）に、起動順 × ロールの行列、キャッシュ単体、transport 統合の 3 群があります。
- [packages/webrtc/tests/transport/dtlsAlert.test.ts](review-diff:packages/webrtc/tests/transport/dtlsAlert.test.ts) の 3 箇所は、待機が消えたことで handshake が先に終わり得るため、固定 `setTimeout` を外しました。
- [packages/webrtc/tests/pbt/leak/leakProbe.ts](review-diff:packages/webrtc/tests/pbt/leak/leakProbe.ts) の `leakFootprint` に `dtls.earlyClientHello` 指標を追加しました。
- [changelog.md](review-diff:changelog.md) の Behavior changes に記載しました。

## 判断理由

- **サーバーソケットを ICE connected より前に作る案は採りませんでした。** nominated pair、fingerprint、role が揃うまで応答を送れず（`Connection.send` は pair が無いと何もしない）、単独では解決しません。
- **待機を短くする案も採りませんでした。** 競合を隠すだけで、全接続が待機を払い続けます。
- 上限超過時は「最新で置き換える」ではなく「新しい側を捨てる」を採りました。最初のフライトを完全に保つためで、後続は再送か後続フラグメントとしてクライアントが再送します（TSDoc に記載）。

## レビュアーが確認すべき点・リスク

- **挙動変更**: 公開 API・SDP・ワイヤ形式は変わりません。変わるのは DTLS クライアントの送信タイミング（ICE connected 直後）です。
- **二重配送**: 注入とクライアントの再送が重なっても、DTLS エンジン側が重複 ClientHello を冪等に扱う前提です。`926.test.ts` の handshake 完了テストが通っていますが、DTLS 1.3 の replay window 周りは実接続で見る価値があります。
- **世代・pair の再確認**: `drain` が `isLivePair` で checklist を見る点（remote-only ICE restart は世代が変わらないため）が設計上の要です。
- **DoS 面**: 保持対象は認証済み pair の ClientHello のみで、数・バイト・時間の三重上限があります。
- **AGENTS.md 規則**: モジュール状態・monkey-patch 禁止のテスト（`moduleState.test.ts` / `monkeyPatch.test.ts`）は本ドキュメント作成時には実行していません。
- チケット完了条件のうち、interop-develop、WPT（`RTCDataChannel-close.html` の many channels）、40 回計測、E2E の結果は、私が確認できた範囲では記録を見つけられていません。

## 検証結果

| 項目 | 結果 |
| --- | --- |
| `cd packages/webrtc && npx vitest run tests/issue/926.test.ts`（本ドキュメント作成時に直接実行） | 1 ファイル 35 テスト全て pass |
| `npm run type` / `npm test` / `test:small` / `pbt:deep` / WPT / interop-develop / E2E | 本ドキュメント作成時には未実行（重い検証のため実行せず、この作業では結果を確認していません） |

テストは固定ミリ秒のしきい値ではなく、サーバー開始を遅らせたうえでの handshake 完了で判定する設計です（コードから読み取った内容であり、時間計測の結果ではありません）。
