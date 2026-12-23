import { EllipticCurves } from "../../../src/handshake/extensions/ellipticCurves";
import { RenegotiationIndication } from "../../../src/handshake/extensions/renegotiationIndication";
import { Signature } from "../../../src/handshake/extensions/signature";
import { UseSRTP } from "../../../src/handshake/extensions/useSrtp";
import { assignLikeFormerConstructor } from "../../utils";

describe("hello extension constructors", () => {
  test.each([
    {
      name: "EllipticCurves",
      create: (props: object) => new EllipticCurves(props),
      empty: () => new EllipticCurves(),
      props: { data: [23, 24] },
    },
    {
      name: "RenegotiationIndication",
      create: (props: object) => new RenegotiationIndication(props),
      empty: () => new RenegotiationIndication(),
      props: { data: 1 },
    },
    {
      name: "Signature",
      create: (props: object) => new Signature(props),
      empty: () => new Signature(),
      props: { data: [{ hash: 4, signature: 3 }] },
    },
    {
      name: "UseSRTP",
      create: (props: object) => new UseSRTP(props),
      empty: () => new UseSRTP(),
      props: { profiles: [1, 7], mki: Buffer.from([0]) },
    },
  ])(
    "$name copies declared fields like Object.assign",
    ({ create, empty, props }) => {
      // Act: props あり / なし / undefined を明示した props で生成する
      const withProps = create(props);
      const withoutProps = create({});
      const withUndefined = create({ type: undefined });

      // Assert: 変更前の Object.assign と同じフィールドになる (省略時は既定値)
      expect(withProps).toStrictEqual(
        assignLikeFormerConstructor(empty, props),
      );
      expect(withoutProps).toStrictEqual(empty());
      expect(withUndefined.type).toBeUndefined();
      expect(withUndefined).toStrictEqual(
        assignLikeFormerConstructor(empty, { type: undefined }),
      );
    },
  );
});
