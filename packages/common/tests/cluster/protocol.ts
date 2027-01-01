/** テストプロセス ⇔ cluster primary ⇔ worker の IPC メッセージ。 */
export interface ClusterRequest {
  id: number;
  worker: number;
  op: string;
  args: unknown[];
}

export interface ClusterFailure {
  message: string;
  code?: string;
}

export type ClusterReply =
  | { type: "online"; worker: number }
  | { type: "exit"; worker: number; code: number | null; signal: string | null }
  | { type: "result"; id: number; value?: unknown; error?: ClusterFailure };

export type ClusterOperations = Record<string, (...args: any[]) => unknown>;

/** worker 側: 受け取った要求を `operations` で実行し、結果を返す。 */
export function serveOperations(operations: ClusterOperations) {
  process.on("message", async ({ id, op, args }: ClusterRequest) => {
    const reply = (rest: { value?: unknown; error?: ClusterFailure }) =>
      process.send!({ type: "result", id, ...rest });
    try {
      reply({ value: await operations[op](...args) });
    } catch (error) {
      const { message, code } = error as NodeJS.ErrnoException;
      reply({ error: { message, code } });
    }
  });
}
