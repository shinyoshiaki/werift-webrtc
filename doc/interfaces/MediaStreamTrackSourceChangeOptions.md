[**werift**](../README.md)

***

[werift](../globals.md) / MediaStreamTrackSourceChangeOptions

# Interface: MediaStreamTrackSourceChangeOptions

Options of [MediaStreamTrack.notifySourceChanged](../classes/MediaStreamTrack.md#notifysourcechanged).

## Properties

### timestampStep?

> `optional` **timestampStep?**: `number`

RTP timestamp increment from the last packet of the old source written
into this track to the first packet of the new one. A source that keeps a
real time line (for example a seeking file player) passes the elapsed
time in clock-rate units, so receivers and RTCP sender reports keep audio
/ video in sync across the switch. The step counts from the last
**written** packet even when that packet was still queued in the sender
(pacing) and is dropped at the switch, so repeated switches do not fall
behind real time. Omitted: step 1 from the last sent packet.
