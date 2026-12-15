import SwiftUI

@main
struct DispatchPhoneApp: App {
  var body: some Scene {
    WindowGroup {
      #if DEBUG
      if CommandLine.arguments.contains("-component-gallery") {
        NavigationStack { ComponentGallery() }
      } else {
        DispatchHomeView()
      }
      #else
      DispatchHomeView()
      #endif
    }
  }
}
