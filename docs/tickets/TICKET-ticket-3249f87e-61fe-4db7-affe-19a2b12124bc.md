## 背景・妥当性
元Issue #572 は耐量子暗号対応の要望。PR #876 により DTLS 1.3 がopt-inで実装されたが、同PRに明記されている通り耐量子鍵交換は対象外。developの `packages/dtls/src/cipher/const.ts` でも従来のX25519/P-256とRSA/ECDSAの定義が中心である。現在は [RFC 10024](https://datatracker.ietf.org/doc/rfc10024/) にハイブリッド鍵交換グループが定義されており、DTLS 1.3への段階的な対応が妥当。

## スコープ
最初は X25519MLKEM768 に限定し、DTLS 1.3の鍵確立の耐量子性（harvest now, decrypt later対策）を改善する。証明書署名・認証まで耐量子化されたことを意味しない。DTLS 1.2や既存のSRTP保護プロファイルは変更しない。

## 実装方針
- DTLS 1.3のsupported_groups/key_share、鍵交換処理にRFC 10024のX25519MLKEM768を追加する。クライアント/サーバーで異なるkey share構造・長さ・共有秘密の組み立て順序を仕様に従って検証する。
- Node.jsのサポート対象バージョンと暗号API（ML-KEM鍵生成、encapsulation/decapsulation）を調査し、利用可能な安全な実装を選択する。独自の暗号プリミティブは実装しない。非対応ランタイムの扱いを明示する。
- 従来のX25519/P-256と共存するopt-in設定を設ける。ハイブリッド必須モードを提供する場合は従来方式への暗黙ダウングレードを禁止する。HelloRetryRequest、cookie、transcript、Finished、エラー処理を既存DTLS 1.3に統合する。
- key share増大に伴うDTLS fragmentation/reassembly、MTU、再送、ICE/SPED利用時のサイズ制約および通常のDTLSへのフォールバックを検証する。
- Chromium/libwebrtc、BoringSSLまたはOpenSSL等の実際の対応バージョン/設定を調べ、相互運用試験を追加する。TLS 1.3の対応をDTLS 1.3対応と同一視しない。

## テスト・完了条件
- [ ] RFC準拠のkey share、双方の共有秘密一致、誤った長さ/不正なkey shareの拒否。
- [ ] werift同士のDTLS 1.3 + SRTP/DataChannel接続と、対応外peerとの明示されたフォールバックまたは拒否。
- [ ] HRR、分割されたClientHello/ServerHello、順序逆転・パケットロス・再送、SPEDのサイズ制約。
- [ ] 既存DTLS 1.2 / 1.3の回帰テストと、対応実装との相互運用。
- [ ] 設定・実行環境・実際に交渉されたグループの確認方法と、署名認証は依然として従来方式である旨を文書化。

Refs #572, #876. これは既存WebRTC仕様への違反を修正するものではなく、互換性を保つ機能拡張として扱う。