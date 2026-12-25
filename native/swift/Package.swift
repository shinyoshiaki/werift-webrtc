// swift-tools-version: 5.9
// Built from native/build/swift, where `npm run native:package` puts these
// sources together with the generated ones and the native library.
import PackageDescription

#if os(Linux)
// Only to compile and test the Swift code: libwerift_ffi.a is given with -L.
let ffi = Target.target(
    name: "WeriftFFI",
    linkerSettings: [.linkedLibrary("werift_ffi"), .linkedLibrary("m"), .linkedLibrary("dl")]
)
#else
let ffi = Target.binaryTarget(name: "WeriftFFI", path: "WeriftFFI.xcframework")
#endif

let package = Package(
    name: "Werift",
    platforms: [.iOS(.v15)],
    products: [.library(name: "Werift", targets: ["Werift"])],
    targets: [
        ffi,
        .target(
            name: "Werift",
            dependencies: ["WeriftFFI"],
            swiftSettings: [.enableExperimentalFeature("StrictConcurrency")]
        ),
        .testTarget(name: "WeriftTests", dependencies: ["Werift"]),
    ]
)
