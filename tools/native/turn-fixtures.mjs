// Records a TURN / STUN scenario by running the product facade on Node.js:
// every call with its result code, outputs and next timer. native/smoke/c/main.c
// replays the calls on the archive and compares the bytes.
//
//   npm run native:fixtures          write native/smoke/c/turn_fixtures.h
//   npm run native:fixtures:check    fail when the committed file differs (test:small)
//
// Random bytes are 0x42 in both runs (main.c defines getrandom()), so nonces,
// transaction IDs and UUIDs match.

import crypto from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { nativeDir } from "./schema.mjs";

const RANDOM = 0x42;
crypto.randomBytes = (size) => Buffer.alloc(size, RANDOM);
crypto.randomUUID = () => "42424242-4242-4242-8242-424242424242";
syncBuiltinESMExports();

const {
  classes,
  encodePasswordAlgorithm,
  Message,
  makeLongTermKey,
  methods,
  parseMessage,
} = await import("../../packages/ice-server/src/index.ts");
const { encodeChannelData } = await import(
  "../../packages/ice-server/src/turn/frame.ts"
);
const facade = await import("../../native/entry.mts");

const USER = "user";
const REALM = "werift";
const PASSWORD = "password";
const SHA256 = 2;
const CLIENT = { transport: 1, addr: "192.0.2.10", port: 50000 };
const PEER = { addr: "198.51.100.20", port: 40000 };
const RELAY = { addr: "203.0.113.1", port: 49152 };

const string = (text) => {
  const bytes = Buffer.from(text);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
};
/** TurnConfig with one credential and every optional field absent. */
const config = Buffer.concat([
  string(REALM),
  Buffer.from([0, 0, 0, 1]),
  string(USER),
  string(PASSWORD),
  Buffer.alloc(7),
]);

const steps = [];
let sessionId = 0;

/** Runs one facade call and records it with its outputs. */
function step(call, args) {
  const a = { now: 0, ids: ["", ""], addr: "", port: 0, transport: 0, ...args };
  const data = args.data ?? Buffer.alloc(0);
  const id = args.id ?? sessionId;
  const code = {
    CLIENT_DATA: () =>
      facade.turnClientData(id, a.now, a.transport, a.addr, a.port, data),
    CLIENT_CLOSED: () =>
      facade.turnClientClosed(id, a.now, a.transport, a.addr, a.port),
    RELAY_PACKET: () =>
      facade.turnRelayPacket(id, a.now, a.ids[0], a.addr, a.port, data),
    RELAY_BOUND: () =>
      facade.turnRelayBound(id, a.now, a.ids[0], a.ids[1], a.addr, a.port),
    RELAY_BIND_FAILED: () => facade.turnRelayBindFailed(id, a.now, a.ids[0]),
    TIMER: () => facade.turnTimer(id, a.now),
  }[call]();
  const outputs = [];
  for (;;) {
    const output = facade.turnPollOutput(id);
    if (output.length === 0) break;
    outputs.push(Buffer.from(output));
  }
  steps.push({
    call,
    ...a,
    data,
    id: args.id ?? 0,
    code,
    outputs: Buffer.concat(outputs),
    timeout: facade.turnPollTimeout(id),
    note: args.note,
  });
  return outputs;
}

/** An authenticated request (SHA-256 password algorithm, MESSAGE-INTEGRITY-SHA256). */
function request(method, transactionByte, nonce, attributes = []) {
  const message = new Message(
    method,
    classes.REQUEST,
    Buffer.alloc(12, transactionByte),
  );
  for (const [key, value] of attributes) message.setAttribute(key, value);
  if (!nonce) return message.bytes;
  const algorithm = (n) =>
    encodePasswordAlgorithm({ algorithm: n, parameters: Buffer.alloc(0) });
  message
    .setAttribute("USERNAME", USER)
    .setAttribute("REALM", REALM)
    .setAttribute("NONCE", nonce.value)
    .setAttribute("PASSWORD-ALGORITHMS", nonce.algorithms)
    .setAttribute("PASSWORD-ALGORITHM", algorithm(SHA256));
  return message.addIntegrity(
    makeLongTermKey(SHA256, USER, REALM, PASSWORD),
    "sha256",
  ).bytes;
}

function record() {
  sessionId = facade.turnNew(config);
  if (sessionId === 0) throw new Error(facade.nativeLastError());
  const client = (now, data, note) =>
    step("CLIENT_DATA", { ...CLIENT, now, data, note });
  const udp = ["REQUESTED-TRANSPORT", 0x11000000];

  client(1000, request(methods.BINDING, 1), "STUN Binding");
  const [challenge] = client(
    1001,
    request(methods.ALLOCATE, 2, undefined, [udp]),
    "Allocate without credentials: 401",
  );
  // sendClient: tag, transport, ip, port, then the data with its length
  const response = parseMessage(
    challenge.subarray(2 + 4 + CLIENT.addr.length + 2 + 4),
  );
  const nonce = {
    value: response.getAttributeValue("NONCE"),
    algorithms: response.getAttributeValue("PASSWORD-ALGORITHMS"),
  };
  client(
    1002,
    request(methods.ALLOCATE, 3, nonce, [udp]),
    "Allocate with credentials: bindRelay",
  );
  const id = crypto.randomUUID();
  step("RELAY_BOUND", {
    ...RELAY,
    now: 1003,
    ids: [id, id],
    note: "Allocate success",
  });
  step("RELAY_PACKET", {
    ...PEER,
    now: 1004,
    ids: [id, ""],
    data: Buffer.from("denied"),
    note: "no permission: ignored",
  });
  client(
    1005,
    request(methods.CREATE_PERMISSION, 4, nonce, [
      ["XOR-PEER-ADDRESS", [PEER.addr, PEER.port]],
    ]),
    "CreatePermission",
  );
  client(
    1006,
    new Message(methods.SEND, classes.INDICATION, Buffer.alloc(12, 5))
      .setAttribute("XOR-PEER-ADDRESS", [PEER.addr, PEER.port])
      .setAttribute("DATA", Buffer.from("to the peer")).bytes,
    "Send indication: sendRelay",
  );
  step("RELAY_PACKET", {
    ...PEER,
    now: 1007,
    ids: [id, ""],
    data: Buffer.from("from the peer"),
    note: "Data indication",
  });
  client(
    1008,
    request(methods.CHANNEL_BIND, 6, nonce, [
      ["CHANNEL-NUMBER", 0x4000],
      ["XOR-PEER-ADDRESS", [PEER.addr, PEER.port]],
    ]),
    "ChannelBind",
  );
  client(
    1009,
    encodeChannelData(0x4000, Buffer.from("channel to the peer")),
    "ChannelData: sendRelay",
  );
  step("RELAY_PACKET", {
    ...PEER,
    now: 1010,
    ids: [id, ""],
    data: Buffer.from("channel from the peer"),
    note: "ChannelData to the client",
  });

  client(1011, Buffer.from("not a STUN message"), "not STUN: ignored");
  client(
    1012,
    request(methods.BINDING, 7).subarray(0, 19),
    "truncated: ignored",
  );
  client(1013, Buffer.alloc(0), "empty: ignored");
  step("CLIENT_DATA", {
    ...CLIENT,
    transport: 9,
    now: 1014,
    data: Buffer.from([1]),
    note: "unknown transport",
  });
  step("CLIENT_DATA", {
    ...CLIENT,
    port: 65536,
    now: 1014,
    data: Buffer.from([1]),
    note: "port out of range",
  });
  step("TIMER", { now: Number.NaN, note: "NaN time" });
  step("TIMER", { id: 999, now: 1014, note: "unknown session" });
  step("CLIENT_DATA", {
    transport: 2,
    addr: "192.0.2.11",
    port: 50001,
    now: 1015,
    data: Buffer.from([0xff, 0xff, 0, 0]),
    note: "malformed TCP stream: closeClient",
  });
  step("RELAY_BOUND", {
    ...RELAY,
    now: 1016,
    ids: ["gone", "gone"],
    note: "bound too late: closeRelay",
  });

  step("TIMER", {
    now: 1003 + 600_000,
    note: "allocation expired: closeRelay",
  });

  // The fixed UUIDs allow one allocation at a time, so TCP comes after it.
  const later = 1003 + 600_000;
  const tcp = { transport: 2, addr: "192.0.2.12", port: 50002 };
  const stream = (at, data, note) =>
    step("CLIENT_DATA", { ...tcp, now: later + at, data, note });
  stream(1, request(methods.ALLOCATE, 8, nonce, [udp]), "TCP: Allocate");
  step("RELAY_BOUND", {
    ...RELAY,
    now: later + 2,
    ids: [id, id],
    note: "TCP: Allocate success",
  });
  stream(
    3,
    request(methods.CHANNEL_BIND, 9, nonce, [
      ["CHANNEL-NUMBER", 0x4000],
      ["XOR-PEER-ADDRESS", [PEER.addr, PEER.port]],
    ]),
    "TCP: ChannelBind",
  );
  step("RELAY_PACKET", {
    ...PEER,
    now: later + 4,
    ids: [id, ""],
    data: Buffer.from("5 oct"),
    note: "TCP: ChannelData padded to 4 bytes",
  });
  step("CLIENT_CLOSED", {
    ...tcp,
    now: later + 5,
    note: "TCP: connection ended: closeRelay",
  });
  facade.turnFree(sessionId);
}

record();

const text = (value) => JSON.stringify(value);
const lines = [
  "/* Generated by tools/native/turn-fixtures.mjs. Do not edit. */",
  '#include "turn_scenario.h"',
  "",
];
const bytes = (name, data) => {
  const hex = [...data].map((b) => `0x${b.toString(16).padStart(2, "0")}`);
  lines.push(`static const uint8_t ${name}[] = {`);
  for (let i = 0; i < hex.length; i += 16)
    lines.push(`  ${hex.slice(i, i + 16).join(", ")},`);
  // An empty array is not valid C.
  if (hex.length === 0) lines.push("  0,");
  lines.push("};");
};
bytes("turn_config", config);
lines.push(`static const int64_t turn_config_len = ${config.length};`, "");
steps.forEach((s, i) => {
  bytes(`step_${i}_data`, s.data);
  bytes(`step_${i}_outputs`, s.outputs);
});
const number = (value) => (Number.isNaN(value) ? "NAN" : `${value}`);
lines.push("", "static const struct turn_step turn_steps[] = {");
steps.forEach((s, i) => {
  lines.push(
    `  {${text(s.note)}, ${s.call}, ${s.id}, ${number(s.now)}, ${s.transport}, {${s.ids.map(text).join(", ")}}, ${text(s.addr)}, ${s.port}, step_${i}_data, ${s.data.length}, ${s.code}, step_${i}_outputs, ${s.outputs.length}, ${s.timeout}},`,
  );
});
lines.push("};", "");
const header = lines.join("\n");
const file = path.join(nativeDir, "smoke/c/turn_fixtures.h");
if (process.argv.includes("--check")) {
  if (readFileSync(file, "utf8") !== header) {
    console.error(
      "native/smoke/c/turn_fixtures.h is out of date; run npm run native:fixtures",
    );
    process.exit(1);
  }
  console.log(`native:fixtures:check: ${steps.length} step(s) OK`);
} else {
  writeFileSync(file, header);
  console.log(`wrote native/smoke/c/turn_fixtures.h (${steps.length} steps)`);
}
for (const s of steps) {
  if (process.env.VERBOSE)
    console.log(
      s.note,
      "->",
      s.code,
      s.outputs[0] ?? "-",
      s.outputs.length,
      s.timeout,
    );
}
