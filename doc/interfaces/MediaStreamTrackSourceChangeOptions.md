[**werift**](../README.md)

***

[werift](../globals.md) / MediaStreamTrackSourceChangeOptions

# Interface: MediaStreamTrackSourceChangeOptions

Options of [MediaStreamTrack.notifySourceChanged](../classes/MediaStreamTrack.md#notifysourcechanged).

## Properties

### timestampStep?

> `optional` **timestampStep?**: `number`

RTP timestamp increment from the last packet written into this track
(also one the sender dropped from its queue) to the new source's first
packet; omitted: 1 from the last sent packet (tests/media/rtpSender.test.ts "notifySourceChanged の timestampStep は、境界で捨てた送信キュー待ちのパケットも含めて最後に書き込んだパケットから数える").
