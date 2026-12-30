// werift:sans-io — no I/O, scriptc --lib buildable. Keep it so (see AGENTS.md "Sans-I/O modules").

// Sans-I/O barrel of werift-common: only modules that carry the marker.
// Import from here (or imports/commonSansIo.ts in the other packages) when a
// file needs only these symbols; index.ts adds event / log / network /
// promise / transport on top, and crc32c, whose tables would otherwise be
// built in every native library that uses this barrel (see crc32c.ts).
export * from "./binary";
export * as binaryData from "./binaryData";
export * from "./crc";
export * from "./ip";
export * from "./number";
export * from "./queue";
export * from "./type";
