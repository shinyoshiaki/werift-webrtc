[**werift-ice**](../README.md)

***

[werift-ice](../globals.md) / connectivityCheckMaxLifetimeMs

# Function: connectivityCheckMaxLifetimeMs()

> **connectivityCheckMaxLifetimeMs**(`config?`): `number`

Maximum lifetime (ms) a connectivity check transaction can last under
`config`: the worst case when the initial timeout reaches its cap, and at
least the single TCP check timeout. The SPED Binding Response replay cache
keeps entries this long so a retransmission that arrives near the end of a
transaction is still answered with the same bytes.

## Parameters

### config?

[`ConnectivityCheckRtoOptions`](../interfaces/ConnectivityCheckRtoOptions.md)

## Returns

`number`
