import XCTest

/// The photo backup's rules, the same ones Android's BackupRulesTest holds.
final class BackupRulesTests: XCTestCase {
  func testItemIdsMatchAndroidsNameUUIDFromBytes() {
    // Java's UUID.nameUUIDFromBytes for the same names: one item, one id,
    // whichever phone sent it.
    XCTAssertEqual(nameUUID("photo:1:2"), "4a8c3259-c36f-398b-8520-8928cd730923")
    XCTAssertEqual(nameUUID("video:42:1797000000"), "e5b0b87d-e777-327d-b42b-e1d18b0bb4e1")
    XCTAssertEqual(nameUUID("ă:é"), "8d624e81-9454-32e0-93ed-299e89e23aff")
  }

  func testAnItemStuckThreeRunsGoesToTheBackOnce() {
    var item = ""
    var runs = 0
    XCTAssertFalse(movesBack("p:a", stuckItem: &item, stuckRuns: &runs))
    XCTAssertFalse(movesBack("p:a", stuckItem: &item, stuckRuns: &runs))
    XCTAssertTrue(movesBack("p:a", stuckItem: &item, stuckRuns: &runs))
    XCTAssertEqual(item, "")
    XCTAssertEqual(runs, 0)
  }

  func testAnotherItemStartsTheCountAgain() {
    var item = ""
    var runs = 0
    XCTAssertFalse(movesBack("p:a", stuckItem: &item, stuckRuns: &runs))
    XCTAssertFalse(movesBack("p:a", stuckItem: &item, stuckRuns: &runs))
    XCTAssertFalse(movesBack("p:b", stuckItem: &item, stuckRuns: &runs))
    XCTAssertEqual(item, "p:b")
    XCTAssertEqual(runs, 1)
  }

  func testItemsOfAlbumsChosenAgainRejoinTheQueueAtItsEnd() {
    let (queue, outside) = rejoinChosen(
      queue: ["p:x"], outside: ["p:a", "v:b", "p:c"], scope: ["a", "b"])
    XCTAssertEqual(queue, ["p:x", "p:a", "v:b"])
    XCTAssertEqual(outside, ["p:c"])
  }

  func testEveryAlbumChosenBringsEverythingBack() {
    let (queue, outside) = rejoinChosen(queue: [], outside: ["p:a", "p:c"], scope: nil)
    XCTAssertEqual(queue, ["p:a", "p:c"])
    XCTAssertEqual(outside, [])
  }
}
