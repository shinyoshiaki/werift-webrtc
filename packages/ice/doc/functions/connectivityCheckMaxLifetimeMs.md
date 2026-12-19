[**werift-ice**](../README.md)

***

[werift-ice](../globals.md) / connectivityCheckMaxLifetimeMs

# Function: connectivityCheckMaxLifetimeMs()

> **connectivityCheckMaxLifetimeMs**(`config?`): `number`

Maximum lifetime (ms) a connectivity check transaction can last under a
local `config`, including the RFC load floor (which can raise the initial
timeout up to the 82 s maximum supported load when no explicit `initialMs`
is set) and at least the single TCP check timeout.

## Parameters

### config?

[`ConnectivityCheckRtoOptions`](../interfaces/ConnectivityCheckRtoOptions.md)

## Returns

`number`
