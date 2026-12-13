import XCTest

/// The e2e build of SilentSilo on the simulator, and what the tests share:
/// the S3 storage on the host (a MinIO the runner forwards to this Mac's
/// 127.0.0.1:9200) and this run's folder in its bucket.
enum E2E {
  static let bundle = "com.silentsilo.mobile"
  static var folder: String {
    ProcessInfo.processInfo.environment["SILENTSILO_E2E_PREFIX"] ?? "ios-run"
  }
  static let endpoint = "http://127.0.0.1:9200"
  /// A folder on this Mac the phones of one run share (the simulator reads
  /// host paths): the recovery code the first one made.
  static var shared: URL {
    URL(fileURLWithPath: ProcessInfo.processInfo.environment["SILENTSILO_E2E_SHARED"] ?? "/tmp")
  }
}

extension XCUIApplication {
  /// The element whose label is `label`, of any kind, once it shows.
  func sees(_ label: String, timeout: TimeInterval = 30) -> XCUIElement {
    let element = descendants(matching: .any)
      .matching(NSPredicate(format: "label CONTAINS %@", label)).firstMatch
    if !element.waitForExistence(timeout: timeout) {
      print(debugDescription)
      XCTFail("no \(label) on screen")
    }
    return element
  }

  func tap(_ label: String, timeout: TimeInterval = 30) {
    let button = buttons[label].firstMatch
    if !button.waitForExistence(timeout: timeout) {
      print(debugDescription)
      XCTFail("no button \(label)")
    }
    reveal(button)
    button.tap()
  }

  /// Types into the field labelled `label`: a text field, a secure one or
  /// a text area, whichever the page made of it.
  func type(_ text: String, into label: String) {
    let kinds = [XCUIElement.ElementType.textField, .secureTextField, .textView]
      .map { NSNumber(value: $0.rawValue) }
    let field = descendants(matching: .any)
      // The page writes labels in capitals with CSS; the text is the same.
      .matching(NSPredicate(format: "elementType IN %@ AND label ==[c] %@", kinds, label))
      .firstMatch
    if !field.waitForExistence(timeout: 30) {
      print(debugDescription)
      XCTFail("no field \(label)")
    }
    reveal(field)
    // The cursor at the end, so what the form filled in can be deleted.
    field.coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()
    if let old = field.value as? String, !old.isEmpty, old != field.placeholderValue {
      field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: old.count + 2))
    }
    field.typeText(text)
    hideKeyboard()
  }

  /// Scrolls the page until `element` can be touched; a tap by coordinate
  /// below the fold reaches nothing.
  func reveal(_ element: XCUIElement) {
    var tries = 0
    while !element.isHittable && tries < 8 {
      webViews.firstMatch.swipeUp(velocity: .slow)
      tries += 1
    }
  }

  /// The keyboard down, so it covers no button the next step taps.
  func hideKeyboard() {
    guard keyboards.count > 0 else { return }
    // The tick on the bar above it ("Done"; the simulator names it "selected").
    let done = buttons.matching(NSPredicate(format: "label IN %@", ["Done", "selected"])).firstMatch
    if done.exists { done.tap() }
    _ = keyboards.firstMatch.waitForNonExistence(timeout: 5)
  }

  /// The S3 form, filled for the forwarded MinIO, then `save`.
  func fillStorage(save: String) {
    // A segmented choice, already on S3 when the form opens.
    let s3 = descendants(matching: .any).matching(NSPredicate(format: "label == 'S3 bucket'")).firstMatch
    if s3.waitForExistence(timeout: 30) { s3.tap() }
    type(E2E.endpoint, into: "Endpoint")
    type("us-east-1", into: "Region")
    type("e2e", into: "Bucket")
    type(E2E.folder, into: "Folder in the bucket (optional)")
    type("silentsilo", into: "Access key ID")
    type("silentsilo123", into: "Secret access key")
    let pathStyle = switches.matching(NSPredicate(format: "label BEGINSWITH 'Path-style'")).firstMatch
    if pathStyle.exists, (pathStyle.value as? String) != "1" { pathStyle.tap() }
    let box = checkBoxes.matching(NSPredicate(format: "label BEGINSWITH 'Path-style'")).firstMatch
    if box.exists { box.tap() }
    tap(save)
  }
}
