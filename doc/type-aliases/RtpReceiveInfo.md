[**werift**](../README.md)

***

[werift](../globals.md) / RtpReceiveInfo

# Type Alias: RtpReceiveInfo

> **RtpReceiveInfo** = `object`

## Properties

### headerExtensions?

> `optional` **headerExtensions?**: readonly `object`[]

What the header extension IDs of the packet mean: the ID → URI list
negotiated at delivery for the m-line that received it. Pass it to `RTCRtpSender.sendRtp()`
as `sourceHeaderExtensions` when forwarding the packet. Unset for a packet
that was not received from a connection.

***

### type

> **type**: [`RtpReceivePacketType`](RtpReceivePacketType.md)
