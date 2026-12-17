// swift-tools-version: 6.0
import Foundation
import PackageDescription

let v5: [SwiftSetting] = [.swiftLanguageMode(.v5)]

let cltFrameworks = "/Library/Developer/CommandLineTools/Library/Developer/Frameworks"
let hasXcode = FileManager.default.fileExists(atPath: "/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform")
let hasCLTTesting = !hasXcode && FileManager.default.fileExists(atPath: cltFrameworks + "/Testing.framework")
let testSwift: [SwiftSetting] = v5 + (hasCLTTesting
    ? [.unsafeFlags(["-F", cltFrameworks, "-Xfrontend", "-disable-cross-import-overlays"])] : [])
let testLink: [LinkerSetting] = hasCLTTesting ? [.unsafeFlags(["-F", cltFrameworks, "-Xlinker", "-rpath", "-Xlinker", cltFrameworks])] : []

let package = Package(
    name: "ChoruxAX",
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "FreefallCore", targets: ["FreefallCore"]),
        .library(name: "FreefallClient", targets: ["FreefallClient"]),
        .executable(name: "chorux-ax-helper", targets: ["ChoruxAXHelper"]),
        .executable(name: "ChoruxFixtureApp", targets: ["FixtureApp"]),
    ],
    targets: [
        .target(name: "FreefallCore", swiftSettings: v5),
        .target(
            name: "FreefallClient",
            dependencies: ["FreefallCore"],
            swiftSettings: v5,
            linkerSettings: [
                .linkedFramework("ScreenCaptureKit"),
                .linkedFramework("AVFoundation"),
                .linkedFramework("ApplicationServices"),
                .linkedFramework("AppKit"),
                .linkedFramework("Carbon"),
            ]
        ),
        .executableTarget(
            name: "ChoruxAXHelper",
            dependencies: ["FreefallCore", "FreefallClient"],
            swiftSettings: v5,
            linkerSettings: [
                .linkedFramework("ApplicationServices"),
                .linkedFramework("AppKit"),
            ]
        ),
        .executableTarget(name: "FixtureApp", swiftSettings: v5),
        .testTarget(name: "FreefallCoreTests", dependencies: ["FreefallCore"], swiftSettings: testSwift, linkerSettings: testLink),
        .testTarget(
            name: "FreefallClientTests",
            dependencies: ["FreefallCore", "FreefallClient"],
            swiftSettings: testSwift,
            linkerSettings: testLink
        ),
    ]
)
