import { OverconstrainedError } from "../../src/overconstrainedError";
import { OverconstrainedError as PolyfillOverconstrainedError } from "../../src/polyfill/api";
import {
  expectOverconstrainedError,
  installTestPolyfill,
} from "./polyfillTestUtils";

describe("OverconstrainedError", () => {
  test("is a DOMException subclass with constraint, name and message", () => {
    // Act: constraint と message を指定して生成する
    const error = new OverconstrainedError("width", "cannot satisfy width");

    // Assert: DOMException のサブクラスで、name / message / constraint を持つ
    expectOverconstrainedError(error, "width");
    expect(error.name).toBe("OverconstrainedError");
    expect(error.message).toBe("cannot satisfy width");
    expect(new OverconstrainedError("height").message).toBe("");
  });

  test("the polyfill exposes the same class", () => {
    // Arrange
    const uninstall = installTestPolyfill([]);
    try {
      // Act: polyfill の公開面と global から class を取得する
      const fromGlobal = (globalThis as { OverconstrainedError?: unknown })
        .OverconstrainedError;

      // Assert: api の export と global が同じ class を指す
      expect(PolyfillOverconstrainedError).toBe(OverconstrainedError);
      expect(fromGlobal).toBe(OverconstrainedError);
    } finally {
      uninstall();
    }
  });
});
