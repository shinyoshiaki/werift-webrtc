[**werift**](../README.md)

***

[werift](../globals.md) / SendRtpOptions

# Type Alias: SendRtpOptions

> **SendRtpOptions** = `object`

Options of [RTCRtpSender.sendRtp](../classes/RTCRtpSender.md#sendrtp) (werift extension).

## Properties

### sourceHeaderExtensions?

> `optional` **sourceHeaderExtensions?**: readonly `object`[]

The ID → URI list of the m-line the packet was received on, normally
`info.headerExtensions` of [MediaStreamTrack.onReceiveRtp](../classes/MediaStreamTrack.md#onreceivertp). Its
header extensions are then sent under the IDs this sender negotiated for
the same URIs. When omitted, the packet's IDs are read as this sender's.
`replaceTrack(receivedTrack)` does this without the option.

#### See

tests/media/headerExtensionForwarding.test.ts
