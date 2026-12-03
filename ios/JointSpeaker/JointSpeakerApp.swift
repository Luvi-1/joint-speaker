import SwiftUI

@main
struct JointSpeakerApp: App {
  var body: some Scene {
    WindowGroup {
      RootView()
    }
  }
}

/// The whole app: the party page, full screen. The page comes from the server
/// built into this app (LocalParty), so nothing else is needed; with
/// `JS_SERVER_HOST` set in Config.xcconfig it comes from that server instead.
struct RootView: View {
  @State private var server = ServerAddress.fixed
  @State private var starting = ServerAddress.fixed == nil
  @State private var loaded = false
  @State private var offline = false
  @State private var reloads = 0

  var body: some View {
    ZStack {
      Color("LaunchBackground").ignoresSafeArea()
      if let server {
        PartyWebView(
          server: server, reloads: reloads,
          onLoaded: {
            loaded = true
            offline = false
          },
          onOffline: { offline = true }
        )
        .ignoresSafeArea()
        if offline {
          OfflineView(
            retry: {
              offline = false
              reloads += 1
            },
            changeServer: ServerAddress.fixed == nil ? { switchServer(to: nil) } : nil)
        } else if !loaded {
          ConnectingView()
        }
      } else if starting {
        ConnectingView()
      } else {
        ServerSetupView { switchServer(to: $0) }
      }
    }
    .task {
      guard server == nil else { return }
      server = await LocalParty.start()
      starting = false
    }
    // A party needs the screen on: the page shows the code and the live meter.
    .onAppear { UIApplication.shared.isIdleTimerDisabled = true }
    // Playing along turns the iPhone's ordinary volume down; if stopping in
    // the background couldn't put it back, do it now.
    .onReceive(NotificationCenter.default.publisher(for: UIApplication.didBecomeActiveNotification)) { _ in
      Task { await HostSpeaker.shared.appCameToFront() }
    }
  }

  private func switchServer(to url: URL?) {
    server = url
    loaded = false
    offline = false
  }
}
