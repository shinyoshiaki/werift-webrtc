import { describe, expect, test, vi } from "vitest";

import {
  createUdpTransport,
  SCTP,
  SCTP_STATE,
  type Transport,
  UdpTransport,
  WEBRTC_PPID,
} from "../src";
import { createUdpTransport as createUdpTransportDirect } from "../src/transport";

describe("public api", () => {
  test("exports createUdpTransport from index", () => {
    expect(createUdpTransport).toBe(createUdpTransportDirect);
    expect(UdpTransport).toBeDefined();
  });

  test("stop does not close transport by default and is idempotent", async () => {
    const transport: Transport = {
      send: vi.fn(async () => {}),
      close: vi.fn(),
    };
    const sctp = SCTP.client(transport);

    await sctp.stop();
    await sctp.stop();

    expect(transport.close).not.toHaveBeenCalled();
  });

  test("stop clears pending handles and blocks timer re-scheduling", async () => {
    vi.useFakeTimers();
    const transport: Transport = {
      send: vi.fn(async () => {}),
      close: vi.fn(),
    };
    const sctp = SCTP.client(transport);
    sctp.setRemotePort(5000);
    sctp.setState(SCTP_STATE.ESTABLISHED);

    for (let i = 0; i < 100; i++) {
      void sctp.send(0, WEBRTC_PPID.STRING, Buffer.from("ping"));
    }
    await Promise.resolve();

    await sctp.stop();
    transport.close();

    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const before = setTimeoutSpy.mock.calls.length;
    (sctp as any).timer1Expired();
    (sctp as any).timer2Expired();
    (sctp as any).timer3Expired();
    await (sctp as any).timerReconfigHandleExpired();
    expect(setTimeoutSpy.mock.calls.length).toBe(before);

    expect((sctp as any).timer1Handle).toBeUndefined();
    expect((sctp as any).timer2Handle).toBeUndefined();
    expect((sctp as any).timer3Handle).toBeUndefined();
    expect((sctp as any).timerReconfigHandle).toBeUndefined();
    expect((sctp as any).sackAtTurnEnd).toBeUndefined();
    expect(sctp.transport.onData).toBeUndefined();
    expect(transport.close).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});
