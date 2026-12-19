/**
 * Debug log of the DTLS 1.3 engine. Kept out of `types.ts` so that file stays
 * Sans-I/O (`debug` comes from the full barrel of werift-common).
 */
import { debug } from "../../imports/common";

export const log = debug("werift-dtls : packages/dtls/src/engine/v1_3");
