import CryptoKit
import Foundation

// The photo backup's rules that need nothing from the phone, apart so the
// unit tests (e2e-ios, LogicTests) compile them on their own.

/// The queue with the items now in `scope` (nil: every album) brought back
/// from `outside` to its end, and what stays outside.
func rejoinChosen(queue: [String], outside: [String], scope: Set<String>?) -> ([String], [String]) {
  guard let scope else { return (queue + outside, []) }
  let back = outside.filter { scope.contains(String($0.dropFirst(2))) }
  let left = outside.filter { !scope.contains(String($0.dropFirst(2))) }
  return (queue + back, left)
}

/// After an item asked to be tried again: whether it has now stopped this
/// many runs in a row that it goes to the back of the queue, so the photos
/// after it are not held up for good. Updates the count.
func movesBack(_ entry: String, stuckItem: inout String, stuckRuns: inout Int) -> Bool {
  if stuckItem == entry {
    stuckRuns += 1
  } else {
    stuckItem = entry
    stuckRuns = 1
  }
  if stuckRuns >= 3 {
    stuckItem = ""
    stuckRuns = 0
    return true
  }
  return false
}

/// The same item id Android's `UUID.nameUUIDFromBytes` makes: MD5, version 3.
func nameUUID(_ name: String) -> String {
  var bytes = Array(Insecure.MD5.hash(data: Data(name.utf8)))
  bytes[6] = (bytes[6] & 0x0f) | 0x30
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  let hex = bytes.map { String(format: "%02x", $0) }.joined()
  let parts = [hex.prefix(8), hex.dropFirst(8).prefix(4), hex.dropFirst(12).prefix(4),
               hex.dropFirst(16).prefix(4), hex.dropFirst(20)]
  return parts.map(String.init).joined(separator: "-")
}
