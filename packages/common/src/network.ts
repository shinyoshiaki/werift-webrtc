import { createSocket, type SocketType } from "dgram";

export type InterfaceAddresses = {
  [K in SocketType]?: string;
};

export const interfaceAddress = (
  type: SocketType,
  interfaceAddresses: InterfaceAddresses | undefined,
) => (interfaceAddresses ? interfaceAddresses[type] : undefined);

export async function randomPort(
  protocol: SocketType = "udp4",
  interfaceAddresses?: InterfaceAddresses,
) {
  const socket = createSocket(protocol);

  setImmediate(() =>
    socket.bind({
      port: 0,
      address: interfaceAddress(protocol, interfaceAddresses),
      // See findPort.
      exclusive: true,
    }),
  );

  await new Promise<void>((r) => {
    socket.once("error", r);
    socket.once("listening", r);
  });

  const port = socket.address()?.port;
  await new Promise<void>((r) => socket.close(() => r()));
  return port;
}

export async function randomPorts(
  num: number,
  protocol: SocketType = "udp4",
  interfaceAddresses?: InterfaceAddresses,
) {
  return Promise.all(
    [...Array(num)].map(() => randomPort(protocol, interfaceAddresses)),
  );
}

/**
 * Finds a free port in `[min, max]`. The probe binds `bindAddress` when it is
 * given (the address the socket will be bound to), otherwise the address of
 * `interfaceAddresses` for `protocol` (wildcard when unset).
 */
export async function findPort(
  min: number,
  max: number,
  protocol: SocketType = "udp4",
  interfaceAddresses?: InterfaceAddresses,
  bindAddress?: string,
) {
  let port: number | undefined;
  const address = bindAddress ?? interfaceAddress(protocol, interfaceAddresses);

  // Port 0 is skipped: the OS would answer with a port outside the range.
  // Test: packages/common/tests/transport.test.ts "findPort never returns a port outside a range starting at 0"
  for (let i = Math.max(min, 1); i <= max; i++) {
    const socket = createSocket(protocol);

    setImmediate(() =>
      socket.bind({
        port: i,
        address,
        // In a cluster worker a shared bind succeeds on a port another worker
        // uses, so the port would look free.
        // Test: packages/common/tests/cluster.test.ts "findPort skips a port another worker uses"
        exclusive: true,
      }),
    );

    const err = await new Promise<Error | void>((r) => {
      socket.once("error", (e) => r(e));
      socket.once("listening", () => r());
    });
    if (err) {
      await new Promise<void>((r) => socket.close(() => r()));
      continue;
    }

    port = socket.address()?.port;
    await new Promise<void>((r) => socket.close(() => r()));
    break;
  }

  if (!port) throw new Error("port not found");

  return port;
}

export type Address = Readonly<[string, number]>;

export { normalizeFamilyNodeV18 } from "./ip";
