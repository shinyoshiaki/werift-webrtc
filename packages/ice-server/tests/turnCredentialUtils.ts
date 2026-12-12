import type { Address } from "../../common/src";
import {
  classes,
  encodePasswordAlgorithm,
  Message,
  makeLongTermKey,
  methods,
  PasswordAlgorithm,
  parseMessage,
  type TurnServerAction,
  TurnServerProtocol,
  type TurnServerProtocolOptions,
} from "../src";

export const TURN_CREDENTIALS = {
  username: "turn-user",
  password: "turn-password",
  realm: "werift.test",
} as const;

const UDP_TRANSPORT = 0x11000000;

/** Long-term key of TURN_CREDENTIALS for a password algorithm. */
export function credentialKey(algorithm: PasswordAlgorithm) {
  return makeLongTermKey(
    algorithm,
    TURN_CREDENTIALS.username,
    TURN_CREDENTIALS.realm,
    TURN_CREDENTIALS.password,
  );
}

/** PASSWORD-ALGORITHM value naming `algorithm` without parameters. */
export function passwordAlgorithmValue(algorithm: number) {
  return encodePasswordAlgorithm({ algorithm, parameters: Buffer.alloc(0) });
}

/**
 * Shared Arrange: a TurnServerProtocol knowing TURN_CREDENTIALS and one UDP
 * loopback client. `send` returns the parsed response to a request.
 */
export function createTurnCredentialServer(
  options: TurnServerProtocolOptions = {},
) {
  const protocol = new TurnServerProtocol({
    realm: TURN_CREDENTIALS.realm,
    getPassword: (username) =>
      username === TURN_CREDENTIALS.username
        ? TURN_CREDENTIALS.password
        : undefined,
    ...options,
  });
  const client = {
    clientId: "udp:127.0.0.1:5000",
    remoteAddress: ["127.0.0.1", 5000] as Address,
    transport: "udp" as const,
    localAddress: ["127.0.0.1", 3478] as Address,
  };
  const send = (request: Message) => {
    const actions = protocol.handleClientDatagram({
      ...client,
      data: request.bytes,
    });
    const sent = actions.find(
      (action): action is Extract<TurnServerAction, { type: "send-client" }> =>
        action.type === "send-client",
    );
    const bindRelay = actions.find((action) => action.type === "bind-relay");
    if (bindRelay?.type === "bind-relay") {
      const bound = protocol.handleRelayBound({
        allocationId: bindRelay.allocationId,
        relayId: bindRelay.relayId,
        relayedAddress: ["127.0.0.1", 40000],
      });
      const response = bound.find((action) => action.type === "send-client");
      return {
        bytes: (response as { data: Buffer }).data,
        message: parseMessage((response as { data: Buffer }).data)!,
      };
    }
    return { bytes: sent!.data, message: parseMessage(sent!.data)! };
  };
  return { protocol, send };
}

export function makeAllocateRequest() {
  return new Message(methods.ALLOCATE, classes.REQUEST).setAttribute(
    "REQUESTED-TRANSPORT",
    UDP_TRANSPORT,
  );
}

/** How a test signs an authenticated request. */
export interface SignOptions {
  nonce: Buffer;
  key: Buffer;
  integrity?: "sha1" | "sha256";
  passwordAlgorithms?: Buffer;
  passwordAlgorithm?: Buffer;
  omit?: ("USERNAME" | "REALM" | "NONCE")[];
  username?: string;
}

/** `request` with long-term credentials attributes, signed as asked. */
export function signRequest(
  request: Message,
  {
    nonce,
    key,
    integrity = "sha1",
    passwordAlgorithms,
    passwordAlgorithm,
    omit = [],
    username = TURN_CREDENTIALS.username,
  }: SignOptions,
) {
  const attributes: [string, unknown][] = [
    ["USERNAME", username],
    ["REALM", TURN_CREDENTIALS.realm],
    ["NONCE", nonce],
  ];
  for (const [name, value] of attributes) {
    if (!omit.includes(name as "USERNAME")) {
      request.setAttribute(name as "USERNAME", value);
    }
  }
  if (passwordAlgorithms) {
    request.setAttribute("PASSWORD-ALGORITHMS", passwordAlgorithms);
  }
  if (passwordAlgorithm) {
    request.setAttribute("PASSWORD-ALGORITHM", passwordAlgorithm);
  }
  return request.addIntegrity(key, integrity).addFingerprint();
}

export { PasswordAlgorithm };
