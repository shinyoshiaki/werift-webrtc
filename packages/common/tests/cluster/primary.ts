import cluster, { type Worker } from "node:cluster";
import type { ClusterReply, ClusterRequest } from "./protocol";

// usage: primary.ts <worker file> <worker count>
// startCluster() が子プロセスとして起動する cluster primary。要求と結果を中継する。
const [, , exec, count] = process.argv;
const send = (reply: ClusterReply) => {
  if (process.connected) process.send!(reply);
};

cluster.setupPrimary({ exec, args: [] });
const workers: Worker[] = Array.from({ length: Number(count) }, (_, index) => {
  const worker = cluster.fork();
  worker.on("online", () => send({ type: "online", worker: index }));
  worker.on("message", (reply: ClusterReply) => send(reply));
  worker.on("exit", (code, signal) =>
    send({ type: "exit", worker: index, code, signal }),
  );
  return worker;
});

process.on("message", (request: ClusterRequest) => {
  workers[request.worker].send(request);
});
// テストプロセスが終わるか stop() したら、worker を残さず終了する。
process.on("disconnect", () => {
  for (const worker of workers) worker.process.kill("SIGKILL");
  process.exit();
});
