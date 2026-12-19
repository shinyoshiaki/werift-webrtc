import NullCipher from "../../../src/cipher/suites/null";

describe("NullCipher", () => {
  test("encrypt and decrypt return the data as is", () => {
    // Arrange
    const cipher = new NullCipher();
    const data = Buffer.from([1, 2, 3]);

    // Act: (session, data) で暗号化・復号する
    const encrypted = cipher.encrypt({}, data);
    const decrypted = cipher.decrypt({}, encrypted);

    // Assert: 同じ Buffer をそのまま返す
    expect(encrypted).toBe(data);
    expect(decrypted).toBe(data);
    expect(cipher.name).toBe("NULL_NULL_NULL");
  });
});
