// Primitives of the byte encoding in native/schema.json: big-endian integers,
// u32 length prefixes, a u8 presence flag before an optional field.

/// An encoding that does not match the schema of this library.
public enum WireError: Error, Equatable {
    case truncated
    case invalidValue
}

struct WireWriter {
    private(set) var output: [UInt8] = []

    mutating func u8(_ value: UInt8) { output.append(value) }

    mutating func bool(_ value: Bool) { u8(value ? 1 : 0) }

    mutating func u16(_ value: UInt16) { integer(value) }

    mutating func u32(_ value: UInt32) { integer(value) }

    mutating func f64(_ value: Double) { integer(value.bitPattern) }

    mutating func bytes(_ value: [UInt8]) {
        u32(UInt32(value.count))
        output.append(contentsOf: value)
    }

    mutating func string(_ value: String) { bytes(Array(value.utf8)) }

    private mutating func integer<T: FixedWidthInteger>(_ value: T) {
        withUnsafeBytes(of: value.bigEndian) { output.append(contentsOf: $0) }
    }
}

struct WireReader {
    private var rest: ArraySlice<UInt8>

    init(_ input: ArraySlice<UInt8>) { rest = input }

    var isAtEnd: Bool { rest.isEmpty }

    mutating func u8() throws -> UInt8 { try integer() }

    mutating func bool() throws -> Bool {
        switch try u8() {
        case 0: return false
        case 1: return true
        default: throw WireError.invalidValue
        }
    }

    mutating func u16() throws -> UInt16 { try integer() }

    mutating func u32() throws -> UInt32 { try integer() }

    mutating func f64() throws -> Double { Double(bitPattern: try integer()) }

    mutating func bytes() throws -> [UInt8] { Array(try take(Int(try u32()))) }

    mutating func string() throws -> String { String(decoding: try take(Int(try u32())), as: UTF8.self) }

    mutating func list<T>(_ item: (inout WireReader) throws -> T) throws -> [T] {
        var items: [T] = []
        for _ in 0..<(try u32()) { items.append(try item(&self)) }
        return items
    }

    private mutating func take(_ count: Int) throws -> ArraySlice<UInt8> {
        guard count <= rest.count else { throw WireError.truncated }
        defer { rest = rest.dropFirst(count) }
        return rest.prefix(count)
    }

    private mutating func integer<T: FixedWidthInteger>() throws -> T {
        try take(MemoryLayout<T>.size).reduce(0) { $0 << 8 | T($1) }
    }
}
