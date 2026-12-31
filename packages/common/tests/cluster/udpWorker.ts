import type { SocketType } from "node:dgram";
import { findPort } from "../../src/network";
import { UdpTransport, type UdpTransportOptions } from "../../src/transport";
import { serveOperations } from "./protocol";

const LOOPBACK = { udp4: "127.0.0.1", udp6: "::1" };
const opened = new Map<
  number,
  { transport: UdpTransport; received: string[] }
>();

const operations = {
  /** loopback に `count` 本の transport を同時に開き、ポートを返す。1 本でも失敗すれば reject する。 */
  async open(type: SocketType, options: UdpTransportOptions = {}, count = 1) {
    const results = await Promise.allSettled(
      Array.from({ length: count }, () =>
        UdpTransport.init(type, { ...options, interfaceAddresses: LOOPBACK }),
      ),
    );
    const ports: number[] = [];
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
      const transport = result.value;
      const received: string[] = [];
      transport.onData = (data) => received.push(data.toString());
      opened.set(transport.port, { transport, received });
      ports.push(transport.port);
    }
    return ports;
  },
  /** `port` の transport が受信したデータ。 */
  received: (port: number) => opened.get(port)!.received,
  async closeAll() {
    await Promise.all(
      [...opened.values()].map(({ transport }) => transport.close()),
    );
    opened.clear();
  },
  findPort: (min: number, max: number) => findPort(min, max, "udp4", LOOPBACK),
};
export type UdpWorkerOperations = typeof operations;

serveOperations(operations);
