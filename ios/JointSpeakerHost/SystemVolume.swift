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
@MainActor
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

/// Udit's trick for letting the host iPhone play along in sync (from his HostSpeaker).
///
/// Spotify plays out of the host straight away, before the other phones can.
/// iOS keeps a separate volume for calls, so the app turns the ordinary volume
/// down to its last step (Spotify's early sound is all but silent, while the
/// capture still gets it at full level) and plays the party's delayed sound
/// through the voice-call path at the volume the ordinary one had.
@MainActor
enum CallPathVolume {
  static let quiet: Float = 0.0625  // one press of the volume button above silent
  private static let savedKey = "volumeBeforePlayingAlong"

  /// Before the call path starts. Answers whether iOS took the change.
  static func quietOtherApps() async -> Bool {
    let session = AVAudioSession.sharedInstance()
    // As an ordinary playing app, "the volume" is the ordinary volume.
    try? session.setCategory(.playback, options: [.mixWithOthers])
    try? session.setActive(true)
    try? await Task.sleep(for: .milliseconds(200))  // iOS reports this path's volume a moment later
    let defaults = UserDefaults.standard
    if defaults.object(forKey: savedKey) == nil { defaults.set(session.outputVolume, forKey: savedKey) }
    return await SystemVolume.shared.set(quiet).ok
  }

  /// Once the call path runs, "the volume" is the call volume: give it the
  /// loudness the ordinary one had. Answers false if iOS keeps one volume for
  /// both (raising it would bring Spotify back too, so it stays quiet).
  static func raiseCallVolume() async -> Bool {
    guard let saved = UserDefaults.standard.object(forKey: savedKey) as? Float else { return true }
    try? await Task.sleep(for: .milliseconds(250))
    guard abs(SystemVolume.now - quiet) > 0.04 else { return false }
    _ = await SystemVolume.shared.set(max(0.5, saved))
    return true
  }

  /// After the call path stops. `onlyIfStillQuiet`: a retry when the app is
  /// opened again, when the person may have set the volume themselves.
  static func restore(onlyIfStillQuiet: Bool = false) async {
    let defaults = UserDefaults.standard
    guard let saved = defaults.object(forKey: savedKey) as? Float else { return }
    let session = AVAudioSession.sharedInstance()
    try? session.setCategory(.playback, options: [.mixWithOthers])
    try? session.setActive(true)
    try? await Task.sleep(for: .milliseconds(200))
    if onlyIfStillQuiet, SystemVolume.now > quiet + 0.04 {
      defaults.removeObject(forKey: savedKey)
      return
    }
    if await SystemVolume.shared.set(saved).ok { defaults.removeObject(forKey: savedKey) }
  }
}
