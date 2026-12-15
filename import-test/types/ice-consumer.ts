// werift-ice の npm 配布物の型宣言だけで型検査する利用側コード (tsc --noEmit 専用、実行しない)。
// werift-ice は `stripInternal` を使わず、@types/multicast-dns を依存に持つ。
// root import・リテラルの動的 import と、multicast-dns の型を使う公開メンバーを確認する。
import type { Candidate, Connection, IceOptions } from "werift-ice";

type WeriftIce = typeof import("werift-ice");

export async function gather(
  options: Partial<IceOptions>,
): Promise<Candidate[]> {
  // hoist-imports-allow: the literal lazy import whose declarations this fixture checks
  const ice: WeriftIce = await import("werift-ice");
  const connection: Connection = new ice.Connection(true, options);
  await connection.gatherCandidates();
  return connection.localCandidates;
}

/** `MdnsLookup.mdnsInstance` は multicast-dns の型を公開する */
export function mdnsOf(connection: Connection) {
  return connection.lookup?.mdnsInstance;
}
