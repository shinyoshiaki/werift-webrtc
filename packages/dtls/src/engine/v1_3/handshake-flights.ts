// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

/**
 * DTLS 1.3 handshake flight functions (index.ts Figure 3).
 *
 * Split like DTLS 1.2 (`src/flight/{client,server}/flightN.ts`).
 * Handlers are functions with `this: Dtls13Host`, assigned on Dtls13Connection.
 */
export type { Dtls13Host, Dtls13HostMethods } from "./host";
