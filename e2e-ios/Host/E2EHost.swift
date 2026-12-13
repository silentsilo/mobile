import SwiftUI

// Only a host for the UI test bundle; the tests drive SilentSilo itself.
@main
struct E2EHost: App {
  var body: some Scene { WindowGroup { Text("SilentSilo e2e host") } }
}
