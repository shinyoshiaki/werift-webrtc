[**werift**](../README.md)

***

[werift](../globals.md) / MediaStreamTrackSourceChangeOptions

# Interface: MediaStreamTrackSourceChangeOptions

Options of [MediaStreamTrack.notifySourceChanged](../classes/MediaStreamTrack.md#notifysourcechanged).

## Properties

### timestampStep?

> `optional` **timestampStep?**: `number`

RTP timestamp increment from the last sent packet of the old source to
the first packet of the new one (default 1). A source that keeps a real
time line (for example a seeking file player) passes the elapsed time in
clock-rate units, so receivers and RTCP sender reports keep audio / video
in sync across the switch.
