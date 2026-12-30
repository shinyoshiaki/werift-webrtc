import { vi } from "vitest";

import { AbortChunk, ErrorChunk } from "../../../sctp/src/chunk";
import { internalsOf } from "../../../sctp/tests/internals";
import { type RTCDataChannel, RTCError, RTCErrorEvent } from "../../src";
import { closed, openChannelPair } from "./dataChannelFlowUtils";

type Recorded = { events: string[]; errors: unknown[] };

/** channel の error / close を、全通知経路について発火順に記録する。 */
function recordErrorAndClose(channel: RTCDataChannel): Recorded {
  const recorded: Recorded = { events: [], errors: [] };
  channel.onerror = (event) => {
    recorded.events.push("onerror");
    recorded.errors.push(event);
  };
  channel.addEventListener("error", (event: unknown) => {
    recorded.events.push("error");
    recorded.errors.push(event);
  });
  channel.addEventListener("close", () => recorded.events.push("close"));
  return recorded;
}

/** 開いた channel を 1 つ追加し、両端を返す。 */
async function addOpenChannel(
  pair: Awaited<ReturnType<typeof openChannelPair>>,
  negotiated: boolean,
  id: number,
) {
  const local = pair.pc1.createDataChannel(`dc${id}`, {
    negotiated,
    ...(negotiated ? { id } : {}),
  });
  const remote = negotiated
    ? pair.pc2.createDataChannel(`dc${id}`, { negotiated, id })
    : await new Promise<RTCDataChannel>((resolve) => {
        pair.pc2.ondatachannel = ({ channel }) => resolve(channel);
      });
  await vi.waitFor(() => expect(remote.readyState).toBe("open"));
  return { local, remote };
}

function expectSctpFailure(errorEvent: unknown, sctpCauseCode: number | null) {
  expect(errorEvent).toBeInstanceOf(RTCErrorEvent);
  const { error } = errorEvent as RTCErrorEvent;
  expect(error).toBeInstanceOf(RTCError);
  expect(error.name).toBe("OperationError");
  expect(error.errorDetail).toBe("sctp-failure");
  expect(error.sctpCauseCode).toBe(sctpCauseCode);
}

describe("the peer's pc.close() fires error (sctp-failure) before close on every channel", () => {
  test.each([false, true])("negotiated=%s", async (negotiated) => {
    // Arrange: 開いた channel を 3 組用意し、相手側の通知を記録する
    const pair = await openChannelPair(
      negotiated ? { negotiated: true, id: 0 } : {},
    );
    try {
      const remotes = [pair.remote];
      for (const id of [1, 2]) {
        remotes.push((await addOpenChannel(pair, negotiated, id)).remote);
      }
      const records = remotes.map(recordErrorAndClose);
      const local = recordErrorAndClose(pair.local);

      // Act: 片側の PeerConnection を閉じる
      await pair.pc1.close();
      await Promise.all(remotes.map(closed));

      // Assert: 相手側の全 channel で error（onerror・listener）が close より先に届く
      for (const record of records) {
        expect(record.events).toEqual(["onerror", "error", "close"]);
        expect(record.errors[0]).toBe(record.errors[1]);
        // Assert: werift の ABORT は原因を持たないので sctpCauseCode は null
        expectSctpFailure(record.errors[0], null);
      }
      // Assert: close() した側には error は届かない
      expect(local.events).toEqual(["close"]);
    } finally {
      await pair.close();
    }
  });
});

test("the cause code of the peer's ABORT becomes sctpCauseCode", async () => {
  // Arrange: 開いた channel の相手側の SCTP association
  const pair = await openChannelPair();
  try {
    const record = recordErrorAndClose(pair.remote);
    const abort = new AbortChunk();
    abort.params = [[ErrorChunk.CODE.UserInitiatedAbort, Buffer.alloc(0)]];

    // Act: User-Initiated Abort (12) 付きの ABORT を受け取る
    await internalsOf(pair.remote.sctp.sctp).receiveChunk(abort);

    // Assert: error の sctpCauseCode は 12
    expect(record.events).toEqual(["onerror", "error", "close"]);
    expectSctpFailure(record.errors[0], 12);
  } finally {
    await pair.close();
  }
});

test("a DTLS failure fires error (sctp-failure) before close", async () => {
  // Arrange: 開いた channel と、その DTLS transport
  const pair = await openChannelPair();
  try {
    const record = recordErrorAndClose(pair.remote);

    // Act: DTLS transport が failed になる
    (pair.remote.sctp.dtlsTransport as any).setState("failed");

    // Assert: error（sctpCauseCode なし）の後に close が届く
    expect(record.events).toEqual(["onerror", "error", "close"]);
    expectSctpFailure(record.errors[0], null);
  } finally {
    await pair.close();
  }
});

test("a channel closed before the peer's pc.close() gets no error", async () => {
  // Arrange: close() で両端とも閉じた channel
  const pair = await openChannelPair();
  try {
    pair.local.close();
    await Promise.all([closed(pair.local), closed(pair.remote)]);
    const local = recordErrorAndClose(pair.local);
    const remote = recordErrorAndClose(pair.remote);

    // Act: その後で片側の PeerConnection を閉じる
    await pair.pc1.close();
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Assert: どちらにも error も close も届かない
    expect(local.events).toEqual([]);
    expect(remote.events).toEqual([]);
  } finally {
    await pair.close();
  }
});
