import XCTest

/// The first iPhone: a silo made with this phone's Face ID key, the
/// recovery code, S3 storage, a login saved and backed up, then a relaunch
/// and an unlock with Face ID, the login still there. The runner answers
/// every Face ID prompt with a match.
final class FirstPhoneTests: XCTestCase {
  override func setUp() { continueAfterFailure = false }

  func testANewSiloIsBackedUpAndOpensWithFaceIDAfterARelaunch() {
    let app = XCUIApplication(bundleIdentifier: E2E.bundle)
    app.launch()
    app.tap("Make a new silo")
    app.type("Phone silo", into: "Name")
    app.tap("Continue")
    app.tap("Create key", timeout: 120)
    app.tap("Make the recovery code", timeout: 120)
    _ = app.sees("There is no copy button")
    // The code, for the second phone: eight groups of four on screen.
    let groups = app.staticTexts.allElementsBoundByIndex.map(\.label)
      .filter { $0.range(of: "^[0-9A-Z]{4}$", options: .regularExpression) != nil }
    XCTAssertEqual(groups.count, 8, "code groups: \(groups)")
    try? groups.joined(separator: "-")
      .write(to: E2E.shared.appendingPathComponent("code.txt"), atomically: true, encoding: .utf8)
    let wrote = app.switches.matching(NSPredicate(format: "label BEGINSWITH 'I wrote the code down'")).firstMatch
    if wrote.exists { wrote.tap() } else { app.sees("I wrote the code down").tap() }
    app.tap("Continue")
    app.fillStorage(save: "Save and back up")
    _ = app.sees("No passwords yet", timeout: 120)

    app.tap("New entry")
    app.tap("Login")
    app.type("Codeberg", into: "Name")
    app.type("correct-horse-battery", into: "Password")
    app.tap("Save")
    _ = app.sees("Codeberg")

    app.terminate()
    app.launch()
    _ = app.sees("Codeberg", timeout: 120)
  }
}
