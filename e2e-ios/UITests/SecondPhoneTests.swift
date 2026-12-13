import XCTest

/// The second iPhone, another simulator: joins the first one's silo from
/// its storage with the recovery code, makes its own Face ID key, sees the
/// first phone's login and adds one of its own.
final class SecondPhoneTests: XCTestCase {
  override func setUp() { continueAfterFailure = false }

  func testASecondPhoneJoinsWithTheRecoveryCode() throws {
    let code = try String(contentsOf: E2E.shared.appendingPathComponent("code.txt"), encoding: .utf8)
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .split(separator: "-").map(String.init)
    XCTAssertEqual(code.count, 8)

    let app = XCUIApplication(bundleIdentifier: E2E.bundle)
    app.launch()
    app.tap("Set up from backup storage")
    app.fillStorage(save: "Continue")
    _ = app.sees("Enter your recovery code", timeout: 120)
    for (i, group) in code.enumerated() {
      app.type(group, into: "Group \(i + 1) of 8")
    }
    app.tap("Continue")
    app.tap("Create key", timeout: 120)
    _ = app.sees("Codeberg", timeout: 180)

    app.tap("New entry")
    app.tap("Login")
    app.type("Forgejo", into: "Name")
    app.type("staple-battery-horse", into: "Password")
    app.tap("Save")
    _ = app.sees("Forgejo")
  }
}
