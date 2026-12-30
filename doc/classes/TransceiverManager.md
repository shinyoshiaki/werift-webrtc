[**werift**](../README.md)

***

[werift](../globals.md) / TransceiverManager

# Class: TransceiverManager

The transceivers of a PeerConnection and their m-lines.

m-line stop, rejection and reuse inside a negotiation:
- A stopping transceiver is offered and answered as a rejected (port 0)
  m-line (JSEP 5.2.2, 5.3.1); the final answer marks it stopped and
  unregisters its routes. werift also writes `inactive` m-lines with port
  0: a port-0 answer stops only a transceiver the application is stopping.
- A remote offer or pranswer m-line without a common codec, or with port 0
  for a known MID, only marks `pendingRejection`; the current pipeline keeps
  running and rollback restores the flag. The commit releases it.
- An application `addTransceiver` reuses only a same-kind position whose
  rejection or stop is committed, with a new MID; a transceiver for a remote
  offer replaces only a stopped one at its index. Neither takes an inactive
  one. A transceiver displaced by a recycling remote offer is marked
  stopped as a reversible change; its sender and receiver stop at the final
  answer.
- A transceiver created for a remote offer is not an application operation
  (no `negotiationneeded`). Rollback removes it unless the application
  uses it (`heldByApplication`: `addTrack()` attached a track to it, even
  one `replaceTrack(null)` / `removeTrack()` detached since, or its sender
  has a track); a kept one returns to its created state. An application `stop()` during the transaction survives rollback.
- Each transceiver records what created it (`createdBy`: `addTrack`,
  `addTransceiver` or `remote`); reusing one with `addTrack()` or
  `replaceTrack()` keeps it. Under `transceiverPairing: "standard"` a remote
  offer pairs an m-section with an unassociated transceiver only if
  `addTrack()` created it (JSEP 5.10). A remote one that `addTrack()` reused
  and a rollback keeps becomes `addTrack` (JSEP 4.1.8.2). The origin is not
  part of the negotiation snapshot.
- A transceiver the application added while a description was pending is
  never committed by it: rollback takes back its MID, m-line and the
  direction a pranswer gave it.
- `setCodecPreferences()` / an attached track only mark codecs for
  re-resolution; the live sender and receiver follow at the local answer
  commit, and a change made during the transaction survives its rollback.

## Constructors

### Constructor

> **new TransceiverManager**(`cname`, `config`, `router`): `TransceiverManager`

#### Parameters

##### cname

`string`

##### config

`Required`\<[`PeerConfig`](../interfaces/PeerConfig.md)\>

##### router

[`RtpRouter`](RtpRouter.md)

#### Returns

`TransceiverManager`

## Properties

### onNegotiationNeeded

> `readonly` **onNegotiationNeeded**: [`Event`](Event.md)\<\[\]\>

***

### onRemoteTransceiverAdded

> `readonly` **onRemoteTransceiverAdded**: [`Event`](Event.md)\<\[[`RTCRtpTransceiver`](RTCRtpTransceiver.md)\]\>

***

### onTrack

> `readonly` **onTrack**: [`Event`](Event.md)\<\[\{ `previous?`: \{ `streams`: `string`[]; `track`: [`MediaStreamTrack`](MediaStreamTrack.md); \}; `streams`: [`MediaStream`](MediaStream.md)[]; `track`: [`MediaStreamTrack`](MediaStreamTrack.md); `transceiver`: [`RTCRtpTransceiver`](RTCRtpTransceiver.md); \}\]\>

***

### onTransceiverAdded

> `readonly` **onTransceiverAdded**: [`Event`](Event.md)\<\[[`RTCRtpTransceiver`](RTCRtpTransceiver.md)\]\>

## Methods

### addTrack()

> **addTrack**(`track`, `streams?`, `createTransport?`): [`RTCRtpTransceiver`](RTCRtpTransceiver.md)

#### Parameters

##### track

[`MediaStreamTrack`](MediaStreamTrack.md)

##### streams?

[`MediaStream`](MediaStream.md)[] = `[]`

##### createTransport?

() => [`RTCDtlsTransport`](RTCDtlsTransport.md)

the transport a new transceiver starts on: it is
  part of the state the transceiver was created with, which a rollback
  of a description pending meanwhile returns it to.

#### Returns

[`RTCRtpTransceiver`](RTCRtpTransceiver.md)

***

### addTransceiver()

> **addTransceiver**(`trackOrKind`, `dtlsTransport?`, `options?`, `__namedParameters?`): [`RTCRtpTransceiver`](RTCRtpTransceiver.md)

#### Parameters

##### trackOrKind

[`Kind`](../type-aliases/Kind.md) \| [`MediaStreamTrack`](MediaStreamTrack.md)\<[`Kind`](../type-aliases/Kind.md)\>

##### dtlsTransport?

[`RTCDtlsTransport`](RTCDtlsTransport.md)

##### options?

`Partial`\<[`TransceiverOptions`](../interfaces/TransceiverOptions.md)\> = `{}`

##### \_\_namedParameters?

###### createdBy?

[`TransceiverOrigin`](../type-aliases/TransceiverOrigin.md) = `...`

The operation creating it (JSEP 5.10 pairing). Defaults to
`"remote"` with `remoteMLineIndex`, else `"addTransceiver"`.

###### remoteMLineIndex?

`number`

remote offer 起因で作る場合の m-line index。確定済み停止位置の自動再利用は行わない

#### Returns

[`RTCRtpTransceiver`](RTCRtpTransceiver.md)

***

### assignTransceiverCodecs()

> **assignTransceiverCodecs**(`transceiver`): `void`

#### Parameters

##### transceiver

[`RTCRtpTransceiver`](RTCRtpTransceiver.md)

#### Returns

`void`

***

### associateMLine()

> **associateMLine**(`transceiver`, `mLineIndex`): `void`

既存の未関連付け transceiver を remote m-line の位置に関連付ける。
同じ位置に停止済みの旧 transceiver があれば m-line から外し、配列上でも置き換える。
(旧 transceiver が位置を持ったままだと MID の割り当て先が重複する)

#### Parameters

##### transceiver

[`RTCRtpTransceiver`](RTCRtpTransceiver.md)

##### mLineIndex

`number`

#### Returns

`void`

***

### close()

> **close**(): `void`

全トランシーバーのreceiver/senderのstopを呼ぶcloseメソッド

#### Returns

`void`

***

### collectStats()

> **collectStats**(`timestamp`): [`RTCStats`](../interfaces/RTCStats.md)[]

#### Parameters

##### timestamp

`number`

#### Returns

[`RTCStats`](../interfaces/RTCStats.md)[]

***

### commitAnswerCodecs()

> **commitAnswerCodecs**(`transceiver`, `remoteMedia`, `answered?`): `void`

Commit an answer's refreshed codec proposal to sender and receiver state.

#### Parameters

##### transceiver

[`RTCRtpTransceiver`](RTCRtpTransceiver.md)

##### remoteMedia

[`MediaDescription`](MediaDescription.md)

##### answered?

`"inactive"` \| `"sendonly"` \| `"recvonly"` \| `"sendrecv"`

The direction the local answer carries for this m-line.

#### Returns

`void`

***

### commitRemoteOffer()

> **commitRemoteOffer**(): `void`

local answer の確定で、拒否予定の m-line を停止・解放する。
remote SDP 起因の停止なので negotiationneeded は要求しない。

#### Returns

`void`

***

### getLocalRtpParams()

> **getLocalRtpParams**(`transceiver`): [`RTCRtpParameters`](../interfaces/RTCRtpParameters.md)

#### Parameters

##### transceiver

[`RTCRtpTransceiver`](RTCRtpTransceiver.md)

#### Returns

[`RTCRtpParameters`](../interfaces/RTCRtpParameters.md)

***

### getReceivers()

> **getReceivers**(): [`RTCRtpReceiver`](RTCRtpReceiver.md)[]

#### Returns

[`RTCRtpReceiver`](RTCRtpReceiver.md)[]

***

### getRemoteRtpParams()

> **getRemoteRtpParams**(`media`, `transceiver`): [`RTCRtpReceiveParameters`](../interfaces/RTCRtpReceiveParameters.md)

#### Parameters

##### media

[`MediaDescription`](MediaDescription.md)

##### transceiver

[`RTCRtpTransceiver`](RTCRtpTransceiver.md)

#### Returns

[`RTCRtpReceiveParameters`](../interfaces/RTCRtpReceiveParameters.md)

***

### getSenders()

> **getSenders**(): [`RTCRtpSender`](RTCRtpSender.md)[]

#### Returns

[`RTCRtpSender`](RTCRtpSender.md)[]

***

### getStatsRootIds()

> **getStatsRootIds**(`selector`): `string`[]

#### Parameters

##### selector

[`MediaStreamTrack`](MediaStreamTrack.md)\<[`Kind`](../type-aliases/Kind.md)\> \| `null` \| `undefined`

#### Returns

`string`[]

***

### getTransceiverByMLineIndex()

> **getTransceiverByMLineIndex**(`index`): [`RTCRtpTransceiver`](RTCRtpTransceiver.md) \| `undefined`

#### Parameters

##### index

`number`

#### Returns

[`RTCRtpTransceiver`](RTCRtpTransceiver.md) \| `undefined`

***

### getTransceivers()

> **getTransceivers**(): [`RTCRtpTransceiver`](RTCRtpTransceiver.md)[]

#### Returns

[`RTCRtpTransceiver`](RTCRtpTransceiver.md)[]

***

### notifyCommittedRemoteTracks()

> **notifyCommittedRemoteTracks**(): `void`

Internal: after a commit, announce the track an m-line that was without
SSRC and RID got from the committed description (its RID tracks were
deferred while it was pending, see `RTCRtpReceiver.deferredRemote`).

#### Returns

`void`

***

### planRemoteRtpCodecs()

> **planRemoteRtpCodecs**(`remoteSdp`, `findTransceiver`, `isStopping?`): `Map`\<`number`, [`NegotiatedCodecs`](../type-aliases/NegotiatedCodecs.md)\>

remote SDP の全 audio/video m-line の codec を副作用なしで解決する。
transceiver の対応付けは本適用と同じ resolver を使い、検証と適用の判定をずらさない。
結果は m-line ごとの送信集合と受信集合 ([NegotiatedCodecs](../type-aliases/NegotiatedCodecs.md))。
- port 0、停止済み / 停止中の m-line は codec 解決をしない (空)
- offer: local capability と MIME が 1 つも一致しない m-line は空とし、
  setRemoteRTP() で拒否する (port 0 answer)。source constraint /
  preference との不一致は NotSupportedError。送信集合 = 受信集合。
- answer / pranswer: `resolveAnswerCodecs()` が判定する。受信集合は
  local offer の codec の範囲に留め、送信集合には answer が追加した
  送信可能な codec も answer の優先順で入れる (RFC 9429 §5.3.1, §5.11)。
  構成済み codec と MIME が 1 つも一致しない m-line は InvalidAccessError
  (Issue #705)。`DescriptionValidation.validateRemote` が状態の変更前に
  この関数を呼ぶので、拒否される answer は何も変えない。

#### Parameters

##### remoteSdp

[`SessionDescription`](SessionDescription.md)

##### findTransceiver

(`remoteMedia`, `index`) => [`RTCRtpTransceiver`](RTCRtpTransceiver.md) \| `undefined`

##### isStopping?

(`transceiver`) => `boolean`

Whether the paired transceiver is stopping or stopped at association.

#### Returns

`Map`\<`number`, [`NegotiatedCodecs`](../type-aliases/NegotiatedCodecs.md)\>

***

### pushTransceiver()

> **pushTransceiver**(`t`): `void`

#### Parameters

##### t

[`RTCRtpTransceiver`](RTCRtpTransceiver.md)

#### Returns

`void`

***

### refreshAnswerCodecs()

> **refreshAnswerCodecs**(`transceiver`, `remoteMedia`): `void`

#### Parameters

##### transceiver

[`RTCRtpTransceiver`](RTCRtpTransceiver.md)

##### remoteMedia

[`MediaDescription`](MediaDescription.md)

#### Returns

`void`

***

### releaseUnassociatedReservations()

> **releaseUnassociatedReservations**(`associated`, `mLineCount`): `void`

remote offer が定義した位置のうち、関連付けられなかった未交渉 transceiver の予約を解除する。
(remote が予約位置を別 kind や別 transceiver で再利用した場合、次の offer で末尾に追加させる)

#### Parameters

##### associated

`Set`\<[`RTCRtpTransceiver`](RTCRtpTransceiver.md)\>

##### mLineCount

`number`

#### Returns

`void`

***

### removeTrack()

> **removeTrack**(`sender`): `boolean`

sender から track を外す。

#### Parameters

##### sender

[`RTCRtpSender`](RTCRtpSender.md)

#### Returns

`boolean`

交渉が必要な変更をした場合 true (呼び出し側が negotiationneeded を要求する)

***

### replaceTransceiver()

> **replaceTransceiver**(`t`, `index`): `void`

#### Parameters

##### t

[`RTCRtpTransceiver`](RTCRtpTransceiver.md)

##### index

`number`

#### Returns

`void`

***

### resolveOfferCodecs()

> **resolveOfferCodecs**(): `Map`\<[`RTCRtpTransceiver`](RTCRtpTransceiver.md), [`RTCRtpCodecParameters`](RTCRtpCodecParameters.md)[]\>

Codecs each transceiver puts in the next offer (`createOffer()`).

Rules (RFC 8829 §5.2.2, RFC 3264 §8.3.2):
- An offer lists everything the transceiver can currently use: the
  configured codecs for its direction, narrowed by a fixed track source
  and by `setCodecPreferences()`. An earlier answer that narrowed the
  negotiated codecs does not narrow later offers (issue #818).
- A transceiver with a negotiated session (`currentDirection` set) has its
  offer codecs resolved again for every offer and they are returned
  here, not written to `transceiver.codecs`: those stay the negotiated
  codecs that the sender, receiver, router, `getPayloadType()` and stats
  use until an answer commits new ones. A `createOffer()` that is never
  applied therefore changes nothing that is sending or receiving.
- A negotiated transceiver offers its negotiated codecs plus that
  capability (`withNegotiatedCodecs`). A direction change (`direction`,
  `removeTrack()`) never takes a negotiated codec off the m-line, even one
  configured for the other direction: only an answer removes codecs.
  Preferences and a fixed source apply to the negotiated codecs too, so
  they still narrow the offer. A codec change that leaves no codec fails
  with `NotSupportedError`, as for a first offer.
- An inactive transceiver can use every configured codec (whatever its
  `direction` attribute), so an inactive first offer has codecs too.
- A negotiated codec is offered as negotiated: payload type, fmtp and
  rtcp-fb all stay as the answer committed them, also when that is the
  remote's form (RFC 3264 §8.3.2). Its configured counterpart is found
  with the rule negotiation pairs codecs by (`pairCodecs`: the same
  format first, then the same MIME type). A negotiated RTX / RED for an
  offered primary is offered as negotiated too.
- A codec offered again (one the last answer left out, also another
  format of a negotiated MIME type such as H264 mode 1 next to a
  negotiated mode 0) takes its
  configured payload type, or a free dynamic one when that type is used
  by another codec in this session (any m-line; the same codec with other
  `a=fmtp` / `a=rtcp-fb` counts as another). RTX `apt` and RED
  references follow the primary's payload type, and an RTX / RED whose
  primary is not offered is dropped.
- A transceiver without a negotiated session resolves as before: its
  codecs are assigned when empty or when a codec change asks for it.

#### Returns

`Map`\<[`RTCRtpTransceiver`](RTCRtpTransceiver.md), [`RTCRtpCodecParameters`](RTCRtpCodecParameters.md)[]\>

***

### setRemoteRTP()

> **setRemoteRTP**(`transceiver`, `remoteMedia`, `type`, `mLineIndex`, `codecs`, `extMapAllowMixed`): `boolean`

remote m-line を transceiver に適用する。
codecs は planRemoteRtpCodecs() で検証済みの解決結果を渡す。
送信集合も受信集合も空、または remote port 0 の m-line は拒否として扱い、
sender/receiver 準備・router 登録・onTrack・TWCC を行わない。
sender は送信集合 (`transceiver.sendCodecs`) で、receiver / router は
受信集合 (`transceiver.codecs`) で準備する。受信集合が空の m-line
(offer と共通の codec がない answer) は RTP の受信経路を登録しない。
answer / pranswer は送信集合を `[[SendCodecs]]`
(`sender.getParameters().codecs`) にする。

#### Parameters

##### transceiver

[`RTCRtpTransceiver`](RTCRtpTransceiver.md)

##### remoteMedia

[`MediaDescription`](MediaDescription.md)

##### type

`"offer"` \| `"answer"` \| `"pranswer"`

##### mLineIndex

`number`

##### codecs

[`NegotiatedCodecs`](../type-aliases/NegotiatedCodecs.md)

##### extMapAllowMixed

`boolean`

#### Returns

`boolean`

受け入れた (RTP を流す) 場合 true

***

### settleStoppingTransceivers()

> **settleStoppingTransceivers**(`negotiatedMids`): `boolean`

answer 確定後に、stopping のまま交渉対象になり得ない transceiver の停止を確定する。
(MID が確定済み local description の非ゼロ m-line にない = offer から外れる)

#### Parameters

##### negotiatedMids

`Set`\<`string`\>

確定済み local description の非ゼロ port の MID

#### Returns

`boolean`

次の自分の offer で port 0 を交渉すべき transceiver があるか
