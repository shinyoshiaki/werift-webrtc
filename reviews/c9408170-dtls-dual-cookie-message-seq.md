---
ide:
  viewer: review-document
  version: 1
  title: "素の UDP の dual-stack client は、2 秒待ってから message_seq 1 の cookie ClientHello を再送して pion/dtls と接続する"
  dock: right
  baseCommit: "b3b325166ec78c5a2993c4f54ab2e53b02f3a60a"
---
# 素の UDP の dual-stack client は、2 秒待ってから message_seq 1 の cookie ClientHello を再送して pion/dtls と接続する

`protocolVersions: [1.3, 1.2]` かつ素の UDP（`peerIdentityMode: "datagram-address"`）の `DtlsClient` は、HelloVerifyRequest（HVR）に答える cookie 付き ClientHello を `message_seq` 0 で送っていました。pion/dtls は 1 以外を受け付けず、ハンドシェイクが止まっていました。今回の変更で、client は「HVR が自分の ClientHello の record 番号を返さず、現在の cookie を繰り返しており、2 秒たっても ServerHello が来ない」ときに限り、同じ cookie の ClientHello を `message_seq` 1 で 1 度だけ再送します。偽造 HVR で BoringSSL 系の DTLS 1.3 server との接続を切られないよう、偽造側が cookie を差し替えられない仕組みも加えています。

このドキュメントは最終 HEAD（reviewIteration 3、`3cddf5810`）を対象にします。この HEAD は、前回までの昇格の仕組みに「cookie を照合する」「cookie の差し替えを echo に限る」を足した差分です。

## 変更前後の流れ

<div style="display:grid;gap:12px;font-family:sans-serif;font-size:13px">
<div style="border:1px solid #c0392b;border-radius:6px;padding:10px">
<b style="color:#c0392b">Before: 素の UDP は常に message_seq 0</b>
<div style="margin-top:6px;display:flex;flex-wrap:wrap;gap:6px;align-items:center">
<span style="background:#888;color:#fff;padding:3px 6px;border-radius:4px">CH-A (seq0, cookieなし)</span>→
<span style="background:#888;color:#fff;padding:3px 6px;border-radius:4px">pion: HVR(cookie, 自前の record 番号)</span>→
<span style="background:#888;color:#fff;padding:3px 6px;border-radius:4px">Flight3: cookie付き CH (seq0)</span>→
<span style="background:#c0392b;color:#fff;padding:3px 6px;border-radius:4px">pion は seq1 以外を無視し HVR を返し直す</span>→
<span style="background:#c0392b;color:#fff;padding:3px 6px;border-radius:4px">isStaleHelloVerifyRequest が無視 → 停止</span>
</div></div>
<div style="border:1px solid #27ae60;border-radius:6px;padding:10px">
<b style="color:#27ae60">After: 条件がそろったら seq1 を 1 度だけ再送</b>
<div style="margin-top:6px;display:flex;flex-wrap:wrap;gap:6px;align-items:center">
<span style="background:#888;color:#fff;padding:3px 6px;border-radius:4px">CH-A (seq0, cookieなし)</span>→
<span style="background:#888;color:#fff;padding:3px 6px;border-radius:4px">pion: HVR(cookie, 自前の record 番号)</span>→
<span style="background:#888;color:#fff;padding:3px 6px;border-radius:4px">Flight3: cookie付き CH (seq0, record 番号は乱数オフセット)</span>→
<span style="background:#27ae60;color:#fff;padding:3px 6px;border-radius:4px">noteHelloVerifyRequest: echo なし かつ cookie 一致 → 証拠</span>→
<span style="background:#27ae60;color:#fff;padding:3px 6px;border-radius:4px">2 秒経過 → resendWithMessageSeq(1)</span>→
<span style="background:#27ae60;color:#fff;padding:3px 6px;border-radius:4px">pion が受理 → 接続</span>
</div></div>
</div>

図の注記: 灰色は変更前後で同じ処理、赤は止まる経路、緑は追加した経路です。分岐点は「HVR が echo か、cookie が使用中のものか、2 秒たったか」です。

## 主要変更

- 昇格の判定は [packages/dtls/src/flight/client/dualCookieMessageSeq.ts:139](review-file:packages/dtls/src/flight/client/dualCookieMessageSeq.ts:139) の `noteHelloVerifyRequest` と [同:164](review-file:packages/dtls/src/flight/client/dualCookieMessageSeq.ts:164) の `readyToPromote` にあります。[この差分](review-diff:packages/dtls/src/flight/client/dualCookieMessageSeq.ts:139)で、HVR の cookie が使用中の cookie と一致しなければ証拠にしない、証拠の cookie が昇格時点の cookie と同じでなければ昇格しない、という 2 つの条件が加わりました。保持する状態は cookie 1 つと自分の CH-A 再送の record 番号だけで、偽造 HVR が増えても状態は増えません。
- 昇格の実行は [packages/dtls/src/client.ts:1429](review-file:packages/dtls/src/client.ts:1429) の `noteDualCookieHelloVerifyRequest` が HVR を記録し、[packages/dtls/src/client.ts:1518](review-file:packages/dtls/src/client.ts:1518) で `Flight3.resendWithMessageSeq(1)` を呼びます。[差分](review-diff:packages/dtls/src/client.ts:1429)では、使用中の cookie を取り出す `cookieInUse` を導入し、HVR の cookie を渡すようにしています。
- 偽造対策の中心は [packages/dtls/src/client.ts:203](review-file:packages/dtls/src/client.ts:203) です。[差分](review-diff:packages/dtls/src/client.ts:203)のとおり、unpinned な cookie 経路では cookie ClientHello の最初の record 番号に `randomInt(0, 2**32)` を足します（定数は [dualCookieMessageSeq.ts:22](review-file:packages/dtls/src/flight/client/dualCookieMessageSeq.ts:22)）。あわせて [packages/dtls/src/context/dtls.ts:83](review-file:packages/dtls/src/context/dtls.ts:83) の `followOnlyEchoedCookieRechallenge` を立てます。
- [packages/dtls/src/flight/client/flight3.ts:169](review-file:packages/dtls/src/flight/client/flight3.ts:169) の `isStaleHelloVerifyRequest` は、この旗が立っているとき、別の cookie の re-challenge を echo（自分の ClientHello の record 番号を返すもの）のときだけ採用します。[差分](review-diff:packages/dtls/src/flight/client/flight3.ts:169)で確認できます。`message_seq` だけでは偽造できるためです。
- [packages/dtls/src/client.ts:1345](review-file:packages/dtls/src/client.ts:1345) では `engine13ConnectStartedAt` を `??=` から `=` に変え、接続開始ごとに待ち時間の起点を取り直します。
- 公開 API の変更はありません。[changelog.md](review-diff:changelog.md) の既存エントリと [packages/dtls/README.md](review-diff:packages/dtls/README.md) を、現在の仕様（cookie 照合・乱数オフセット）に合わせて更新しています。

## 判断理由

| 案 | 採否 | 理由 |
| --- | --- | --- |
| 素の UDP でも常に `message_seq` 1 | 不採用 | 偽造 HVR 1 つで、BoringSSL の DTLS 1.3 server は `EXCESS_HANDSHAKE_DATA` で切断する |
| 変更なし（seq 0 のまま） | 不採用 | pion/dtls と接続できない |
| 証拠＋2 秒待ち＋1 度だけ再送（採用） | 採用 | 本物の 1.3 server は通常 2 秒以内に ServerHello を返すので、先に 1.3 に確定する |
| 偽造 HVR にも cookie を追従 | 不採用 | 偽造側が cookie を差し替えられるため、cookie 照合と echo 限定にした |

## レビュアーが確認すべき点・リスク

- 待ち時間の影響: pion/dtls との接続は、ICE 経路より約 2 秒遅くなります。echo する server（werift、OpenSSL）は挙動が変わりません。
- 残る残余リスク（changelog にも明記）: 自分の HVR で 1.3 engine を park させた偽造者がいて、ServerHello が 2 秒以内に届かない（往復 1 秒超の経路で 1 度ロス、または往復 2 秒超など）場合、client は `message_seq` 1 を送り、BoringSSL 系 server が切断します。
- 新しい誤昇格: `message_seq` 0 の cookie ClientHello を受け付けるが、非 echo の HVR で同じ cookie を繰り返す DTLS 1.2 server は、flight 4 が 2 秒以内に届かないと昇格され、transcript が食い違って `handshake_failure` になります。[lenientServerPromotion の property テスト](review-file:packages/dtls/tests/pbt/lenientServerPromotion/lenientServerPromotionProperty.test.ts)がこのケースを扱います。
- 乱数オフセットは 48 bit の record 番号の中に収まります（`2**32` 未満）。`node:crypto` の `randomInt` を `client.ts` が使うため、`// werift:sans-io` マーカーの有無が影響しないか確認してください。
- 確認箇所: [self12_dual_cookie_message_seq.test.ts](review-file:packages/dtls/tests/e2e/self12_dual_cookie_message_seq.test.ts) が、素の UDP の昇格・echo server の非昇格・別 cookie の偽造 HVR の非採用を実コードで確認します。

## 検証結果

このドキュメントの作成担当は、テストやビルドを実行していません。以下は、変更の差分とチケットから読み取った内容です。

- 追加・更新されたテスト（差分から確認）: `tests/e2e/self12_dual_cookie_message_seq.test.ts`、`tests/pbt/lenientServerPromotion/*`、`tests/pbt/strictServerPromotion/*`、`tests/pbt/helloVerifyRequest/*`、`tests/pbt/dualCookiePromotion/*`、`tests/utils.ts`、`tests/pbt/suites.ts`。
- 実行結果はこのドキュメントの対象外です。レビュー済みの結果は、チケットと CI の記録を確認してください。
