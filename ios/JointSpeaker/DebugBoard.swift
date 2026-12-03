import Foundation
import os

/// A notice board for finding sync problems on a real iPhone: the latest
/// facts from each part of the app, and a running log of what happened.
/// The built-in server shows it at `/debug` in debug builds.
nonisolated final class DebugBoard: Sendable {
  static let shared = DebugBoard()

  private struct State {
    var facts: [String: String] = [:]  // name -> JSON
    var log: [String] = []
  }

  private let state = OSAllocatedUnfairLock(initialState: State())
  private let started = Date()

  /// Posts the latest facts under `name`.
  func set(_ name: String, _ facts: [String: Any]) {
    let json = Self.json(facts)
    state.withLock { $0.facts[name] = json }
  }

  /// Adds a line to the log (the last 400 are kept), stamped with seconds since launch.
  func log(_ line: String) {
    let stamp = String(format: "%8.2f", Date().timeIntervalSince(started))
    state.withLock {
      $0.log.append("\(stamp)  \(line)")
      if $0.log.count > 400 { $0.log.removeFirst($0.log.count - 400) }
    }
  }

  /// Everything, as one JSON object.
  func dump() -> String {
    let (facts, log) = state.withLock { ($0.facts, $0.log) }
    let parts = facts.sorted { $0.key < $1.key }.map { "\(Self.json($0.key)):\($0.value)" }
    return "{" + (parts + ["\"log\":\(Self.json(log))"]).joined(separator: ",") + "}"
  }

  static func json(_ value: Any) -> String {
    let wrapped = JSONSerialization.isValidJSONObject(value) ? value : [value]
    guard var text = (try? JSONSerialization.data(withJSONObject: wrapped)).map({ String(decoding: $0, as: UTF8.self) }) else { return "null" }
    if !JSONSerialization.isValidJSONObject(value) { text = String(text.dropFirst().dropLast()) }
    return text
  }
}
