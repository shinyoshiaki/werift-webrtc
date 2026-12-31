[**werift**](../README.md)

***

[werift](../globals.md) / ProbeReservation

# Interface: ProbeReservation

Reservation taken **before** the async send (pin `CurrentCluster`).

## Properties

### clusterId

> **clusterId**: `number`

***

### nextSendTimeMs

> **nextSendTimeMs**: `number`

Next allowed send time on the `milliTime()` clock (MinusInfinity →
send immediately).
