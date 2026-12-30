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
import { internalsOf } from "./utils";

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
    internalsOf(sctp).timer1Expired();
    internalsOf(sctp).timer2Expired();
    internalsOf(sctp).timer3Expired();
    await internalsOf(sctp).timerReconfigExpired();
    expect(setTimeoutSpy.mock.calls.length).toBe(before);

    expect(internalsOf(sctp).timer1At).toBeUndefined();
    expect(internalsOf(sctp).timer2At).toBeUndefined();
    expect(internalsOf(sctp).timer3At).toBeUndefined();
    expect(internalsOf(sctp).timerReconfigAt).toBeUndefined();
    expect(internalsOf(sctp).sackAtTurnEnd).toBe(false);
    expect(sctp.transport.onData).toBeUndefined();
    expect(transport.close).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });
});
