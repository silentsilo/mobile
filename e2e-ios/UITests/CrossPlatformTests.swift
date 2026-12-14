import XCTest

/// The iPhone in the cross-platform scenario (tools/cross-platform beside
/// the repositories): joins the silo a computer made, with its recovery
/// code, sees the computer's and the Android phone's logins, adds its own
/// and syncs. Skipped unless SILENTSILO_E2E_CROSS is set.
final class CrossPlatformTests: XCTestCase {
  override func setUp() { continueAfterFailure = false }

  func testTheIPhoneJoinsTheComputersSilo() throws {
    try XCTSkipUnless(
      ProcessInfo.processInfo.environment["SILENTSILO_E2E_CROSS"] != nil,
      "only in the cross-platform scenario")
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
    _ = app.sees("From desktop", timeout: 180)
    _ = app.sees("From Android")

    app.tap("New entry")
    app.tap("Login")
    app.type("From iPhone", into: "Name")
    app.type("iphone-password-1", into: "Password")
    app.tap("Save")
    _ = app.sees("From iPhone")
    // The entry's own page hides the tab bar: back to the list first.
    app.tap("Passwords")

    // The tab bar: a tab or a button, as the web view gives it.
    let kinds = [XCUIElement.ElementType.tab, .button].map { NSNumber(value: $0.rawValue) }
    let silo = app.descendants(matching: .any)
      .matching(NSPredicate(format: "elementType IN %@ AND label == 'Silo'", kinds)).firstMatch
    XCTAssertTrue(silo.waitForExistence(timeout: 30))
    silo.tap()
    app.tap("Sync now")
    _ = app.sees("Synced", timeout: 120)
  }
}
