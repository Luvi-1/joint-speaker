import AVFoundation
import MediaPlayer
import UIKit

/// Reads and sets the iPhone's volume from code.
///
/// iOS keeps more than one volume: the ordinary one for music and video, and
/// a separate one for calls. Which one this changes depends on what kind of
/// sound the app is making at that moment (see HostSpeaker, which uses the
/// difference to quieten Spotify without quietening the party).
///
/// iOS has no direct call for setting the volume. The system's own volume
/// slider (MPVolumeView) can be moved from code, which is what this does.
final class SystemVolume {
  static let shared = SystemVolume()

  private var view: MPVolumeView?

  /// The volume of the kind of sound this app is making right now, 0...1.
  nonisolated static var now: Float { AVAudioSession.sharedInstance().outputVolume }

  /// Sets that volume. Answers whether iOS took it, and the volume afterwards.
  func set(_ value: Float) async -> (ok: Bool, now: Float) {
    if view?.window == nil {
      view?.removeFromSuperview()
      view = nil
      let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
      guard let window = windows.first(where: \.isKeyWindow) ?? windows.first else { return (false, Self.now) }
      // Off screen, but part of the window: the slider only works there, and
      // it keeps iOS from flashing its volume bar over the app.
      let fresh = MPVolumeView(frame: CGRect(x: -4000, y: -4000, width: 200, height: 40))
      window.addSubview(fresh)
      view = fresh
      try? await Task.sleep(for: .milliseconds(150))  // it builds its slider a moment later
    }
    guard let view, let slider = Self.slider(in: view) else { return (false, Self.now) }
    let wanted = min(1, max(0, value))
    slider.setValue(wanted, animated: false)
    slider.sendActions(for: .valueChanged)
    for _ in 0..<12 {  // iOS applies it a moment later
      try? await Task.sleep(for: .milliseconds(50))
      if abs(Self.now - wanted) < 0.035 { return (true, Self.now) }
    }
    return (false, Self.now)
  }

  private static func slider(in view: UIView) -> UISlider? {
    if let slider = view as? UISlider { return slider }
    for child in view.subviews {
      if let found = slider(in: child) { return found }
    }
    return nil
  }
}
