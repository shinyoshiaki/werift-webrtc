import { fork } from "node:child_process";
import { join } from "node:path";
import type { ClusterOperations, ClusterReply } from "./protocol";

type Operation<T extends ClusterOperations> = <K extends keyof T & string>(
  op: K,
  ...args: Parameters<T[K]>
) => Promise<Awaited<ReturnType<T[K]>>>;

const REQUEST_TIMEOUT_MS = 20_000;

/**
 * `workerFile` を実行する `count` 個の cluster worker を、別プロセスの primary の下で
 * 起動する (vitest のプロセス自体は primary にしない)。各 worker は `workerFile` が
 * `serveOperations()` に渡した操作を呼ぶ関数になる。worker が落ちると、
 * その worker への実行中と以後の要求は stderr 付きで reject する。
 */
export async function startCluster<T extends ClusterOperations>(
  workerFile: string,
  count: number,
) {
  const primary = fork(
    join(__dirname, "primary.ts"),
    [workerFile, String(count)],
    {
      execArgv: [
        "--disable-warning=ExperimentalWarning",
        "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
        "--import",
        join(__dirname, "../../../../tools/node-ts/register.mjs"),
      ],
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
  let stderr = "";
  primary.stderr!.on("data", (data) => {
    stderr += data;
  });

  const pending = new Map<
    number,
    { worker: number; settle: (error?: Error, value?: unknown) => void }
  >();
  const exited = new Map<number, string>();
  const online = new Set<number>();
  let nextId = 0;
  let onChange = () => {};

  const markExited = (worker: number, reason: string) => {
    if (exited.has(worker)) return;
    exited.set(worker, reason);
    // stderr の残りが届いてから reject する。
    setTimeout(() => {
      for (const request of [...pending.values()]) {
        if (request.worker === worker) request.settle(exitError(worker));
      }
      onChange();
    }, 100);
  };
  const exitError = (worker: number) =>
    new Error(`worker ${worker} exited (${exited.get(worker)})\n${stderr}`);

  primary.on("message", (reply: ClusterReply) => {
    if (reply.type === "online") {
      online.add(reply.worker);
      onChange();
    } else if (reply.type === "exit") {
      markExited(reply.worker, `${reply.code ?? reply.signal}`);
    } else {
      const { error, value } = reply;
      pending
        .get(reply.id)
        ?.settle(
          error && Object.assign(new Error(error.message), error),
          value,
        );
    }
  });
  const primaryExited = new Promise<void>((resolve) => {
    primary.once("exit", (code, signal) => {
      for (let i = 0; i < count; i++) {
        markExited(i, `primary ${code ?? signal}`);
      }
      resolve();
    });
  });

  const call =
    (worker: number): Operation<T> =>
    (op, ...args) =>
      new Promise((resolve, reject) => {
        if (exited.has(worker)) return reject(exitError(worker));
        const id = nextId++;
        const settle = (error?: Error, value?: unknown) => {
          clearTimeout(timer);
          pending.delete(id);
          error ? reject(error) : resolve(value as any);
        };
        const timer = setTimeout(
          () =>
            settle(new Error(`worker ${worker} ${op} timed out\n${stderr}`)),
          REQUEST_TIMEOUT_MS,
        );
        pending.set(id, { worker, settle });
        primary.send({ id, worker, op, args });
      });

  /** primary と worker を必ず終了させる。 */
  const stop = async () => {
    if (primary.connected) primary.disconnect();
    const timer = setTimeout(() => primary.kill("SIGKILL"), 5_000);
    await primaryExited;
    clearTimeout(timer);
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`cluster did not start\n${stderr}`)),
        REQUEST_TIMEOUT_MS,
      );
      onChange = () => {
        if (online.size !== count && exited.size === 0) return;
        clearTimeout(timer);
        exited.size ? reject(exitError([...exited.keys()][0])) : resolve();
      };
      onChange();
    });
  } catch (error) {
    await stop();
    throw error;
  }

  return {
    workers: Array.from({ length: count }, (_, i) => call(i)),
    stop,
  };
}
