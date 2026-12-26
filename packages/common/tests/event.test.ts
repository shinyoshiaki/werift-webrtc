import { describe, expect, test } from "vitest";

import { Event } from "../src/event";

describe("Event.executeIsolated", () => {
  test("先に登録した購読者が例外を投げても、後の購読者はすべて実行される", () => {
    // Arrange: 1 番目の購読者は例外を投げる
    const event = new Event<[number]>();
    const received: number[] = [];
    const errors: unknown[] = [];
    event.subscribe(() => {
      throw new Error("listener failed");
    });
    event.subscribe((value) => received.push(value));
    event.subscribe((value) => received.push(value * 10));

    // Act: 購読者ごとに隔離して通知する
    event.executeIsolated((error) => errors.push(error), 1);

    // Assert: 後の購読者は実行され、例外は onError に 1 回だけ渡る
    expect(received).toEqual([1, 10]);
    expect(errors).toHaveLength(1);
    expect(String(errors[0])).toContain("listener failed");
  });

  test("execute() は従来どおり例外で反復を止めて呼び出し元へ伝える", () => {
    // Arrange
    const event = new Event<[]>();
    const later = vi.fn();
    event.subscribe(() => {
      throw new Error("listener failed");
    });
    event.subscribe(later);

    // Act / Assert: execute() は例外を投げ、後の購読者は実行されない（既存の挙動）
    expect(() => event.execute()).toThrow("listener failed");
    expect(later).not.toHaveBeenCalled();
  });

  test("complete 後の executeIsolated は何もしない", () => {
    // Arrange
    const event = new Event<[]>();
    const listener = vi.fn();
    event.subscribe(listener);
    event.complete();

    // Act: 終了後に通知する
    event.executeIsolated(() => undefined);

    // Assert: 購読者は呼ばれない
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("Event.executeUntil", () => {
  test("停止の述語が true になったら、残りの購読者は呼ばない", () => {
    // Arrange: 2 番目の購読者が停止を指示する
    const event = new Event<[number]>();
    const received: string[] = [];
    let stopped = false;
    event.subscribe(() => received.push("first"));
    event.subscribe(() => {
      received.push("second");
      stopped = true;
    });
    event.subscribe(() => received.push("third"));

    // Act: 購読者ごとに停止を確認しながら通知する
    event.executeUntil(
      () => stopped,
      () => undefined,
      1,
    );

    // Assert: 停止を指示した購読者までが呼ばれる
    expect(received).toEqual(["first", "second"]);
  });

  test("購読者の例外は onError に渡し、停止していなければ次の購読者を呼ぶ", () => {
    // Arrange: 1 番目は例外、2 番目は例外の後に停止を指示する
    const event = new Event<[]>();
    const received: string[] = [];
    const errors: unknown[] = [];
    let stopped = false;
    event.subscribe(() => {
      throw new Error("listener failed");
    });
    event.subscribe(() => {
      received.push("second");
      stopped = true;
      throw new Error("after stop");
    });
    event.subscribe(() => received.push("third"));

    // Act
    event.executeUntil(
      () => stopped,
      (error) => errors.push(error),
    );

    // Assert: 例外は 2 件とも onError に渡り、停止後の購読者は呼ばれない
    expect(received).toEqual(["second"]);
    expect(errors.map(String)).toEqual([
      "Error: listener failed",
      "Error: after stop",
    ]);
  });

  test("通知中に解除された購読者は呼ばず、追加された購読者はその通知では呼ばない", () => {
    // Arrange: 1 番目が 2 番目を解除し、新しい購読者を追加する
    const event = new Event<[]>();
    const received: string[] = [];
    const second = { unSubscribe: () => {} };
    event.subscribe(() => {
      received.push("first");
      second.unSubscribe();
      event.subscribe(() => received.push("added"));
    });
    second.unSubscribe = event.subscribe(() =>
      received.push("second"),
    ).unSubscribe;
    event.subscribe(() => received.push("third"));

    // Act
    event.executeUntil(
      () => false,
      () => undefined,
    );

    // Assert: 解除された 2 番目と追加された購読者は呼ばれない
    expect(received).toEqual(["first", "third"]);
  });

  test("complete 後の executeUntil は何もしない", () => {
    // Arrange
    const event = new Event<[]>();
    const listener = vi.fn();
    event.subscribe(listener);
    event.complete();

    // Act: 終了後に通知する
    event.executeUntil(
      () => false,
      () => undefined,
    );

    // Assert: 購読者は呼ばれない
    expect(listener).not.toHaveBeenCalled();
  });
});

describe("Event の promise 購読者（queuingSubscribe）", () => {
  const executors = [
    [
      "execute",
      (event: Event<[number]>, value: number) => event.execute(value),
    ],
    [
      "executeIsolated",
      (event: Event<[number]>, value: number) =>
        event.executeIsolated(() => undefined, value),
    ],
    [
      "executeUntil",
      (event: Event<[number]>, value: number) =>
        event.executeUntil(
          () => false,
          () => undefined,
          value,
        ),
    ],
  ] as const;

  test.each(executors)(
    "%s: 同期購読者が通知中に追加した promise 購読者は、同じ通知で呼ばれる",
    async (_name, notify) => {
      // Arrange: 最初の通知で promise 購読者を追加する同期購読者
      const event = new Event<[number]>();
      const received: number[] = [];
      const unsubscribe = event.subscribe(() => {
        unsubscribe.unSubscribe();
        event.queuingSubscribe(async (value) => {
          received.push(value);
        });
      });

      // Act: 1 回だけ通知する
      notify(event, 7);
      await Promise.resolve();

      // Assert: 追加された promise 購読者がその通知の値で呼ばれる
      expect(received).toEqual([7]);
    },
  );

  test.each(executors.slice(0, 2))(
    "%s: 同期購読者が通知中に始めた watch() は、同じ通知で解決する",
    async (_name, notify) => {
      // Arrange: 最初の通知でだけ watch() を始める同期購読者
      const event = new Event<[number]>();
      let watched: Promise<[number]> | undefined;
      event.subscribe(() => {
        watched ??= event.watch((value) => value === 3);
      });

      // Act: 条件を満たす値で 1 回だけ通知する
      notify(event, 3);

      // Assert: watch() はその通知の値で解決する
      expect(watched).toBeDefined();
      await expect(watched).resolves.toEqual([3]);
    },
  );

  test("executeUntil で停止したときは promise 購読者を呼ばない", async () => {
    // Arrange: promise 購読者と、呼ばれたら停止させる同期購読者
    const event = new Event<[number]>();
    const queued = vi.fn(async () => undefined);
    let stopped = false;
    event.subscribe(() => {
      stopped = true;
    });
    event.queuingSubscribe(queued);

    // Act: 停止の述語つきで通知する
    event.executeUntil(
      () => stopped,
      () => undefined,
      1,
    );
    await Promise.resolve();

    // Assert: 停止したので promise 購読者は呼ばれない
    expect(queued).not.toHaveBeenCalled();
  });

  test.each(executors)(
    "%s: promise 購読者の reject は onerror に渡る",
    async (_name, notify) => {
      // Arrange: reject する promise 購読者
      const event = new Event<[number]>();
      const errors: unknown[] = [];
      event.onerror = (error) => errors.push(error);
      event.queuingSubscribe(async () => {
        throw new Error("queued failed");
      });

      // Act: 通知して、非同期の購読者が終わるまで待つ
      notify(event, 1);
      await new Promise((resolve) => setImmediate(resolve));

      // Assert: reject は onerror に 1 回だけ渡る
      expect(errors).toHaveLength(1);
      expect(String(errors[0])).toContain("queued failed");
    },
  );

  test.each(executors)(
    "%s: promise 購読者がいなくても同期購読者は呼ばれ、onerror は呼ばれない",
    async (_name, notify) => {
      // Arrange: 同期購読者だけ
      const event = new Event<[number]>();
      const received: number[] = [];
      const onerror = vi.fn();
      event.onerror = onerror;
      event.subscribe((value) => received.push(value));

      // Act: 通知する
      notify(event, 5);
      await new Promise((resolve) => setImmediate(resolve));

      // Assert: 同期購読者だけが呼ばれ、エラーは報告されない
      expect(received).toEqual([5]);
      expect(onerror).not.toHaveBeenCalled();
    },
  );

  test("queuingSubscribe の unSubscribe は購読者を外し、hasSubscribers を戻して通知しない", async () => {
    // Arrange: promise 購読者を 1 つ登録した Event
    const event = new Event<[number]>();
    const queued = vi.fn(async () => undefined);
    const { unSubscribe } = event.queuingSubscribe(queued);
    expect(event.hasSubscribers).toBe(true);

    // Act: unSubscribe で解除してから通知する
    unSubscribe();
    event.execute(1);
    await new Promise((resolve) => setImmediate(resolve));

    // Assert: 購読者は呼ばれず、削除後に再度解除しても hasSubscribers は false のまま
    expect(queued).not.toHaveBeenCalled();
    expect(event.hasSubscribers).toBe(false);
    unSubscribe();
    expect(event.hasSubscribers).toBe(false);
  });
});
