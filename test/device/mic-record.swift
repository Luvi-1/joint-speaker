// Records this Mac's microphone for a measuring session (see session.mjs).
// The Mac is only the measuring instrument: it hears the phones from outside,
// so its numbers don't depend on anything the app believes about itself.
//
// Build and run from the repository root:
//   swiftc -O test/device/mic-record.swift -o /tmp/mic-record
//   /tmp/mic-record 10 /tmp/room.f32
//
// It records until its input is closed or the seconds run out, writes mono
// 32-bit float samples to the file, and prints two lines of JSON: one when
// sound really started arriving, and one at the end with the sample rate and
// the clock time (Unix ms) of the first sample.

import AVFoundation
import Foundation

final class Take: @unchecked Sendable {
  private let lock = NSLock()
  private var samples: [Float] = []
  private var rate = 0.0
  private var startUnixMs = 0.0
  private var nextSampleTime: Int64?
  private var announced = false

  func add(_ buffer: AVAudioPCMBuffer, _ when: AVAudioTime) {
    guard let channel = buffer.floatChannelData?[0] else { return }
    let frames = Int(buffer.frameLength)
    guard frames > 0 else { return }
    lock.lock()
    defer { lock.unlock() }
    if samples.isEmpty {
      rate = buffer.format.sampleRate
      // When the first sample was heard, on the clock everything else uses.
      let nowHost = AVAudioTime.seconds(forHostTime: mach_absolute_time())
      let heardHost = when.isHostTimeValid ? AVAudioTime.seconds(forHostTime: when.hostTime) : nowHost - Double(frames) / rate
      startUnixMs = (Date().timeIntervalSince1970 - (nowHost - heardHost)) * 1000
    } else if when.isSampleTimeValid, let expected = nextSampleTime, when.sampleTime > expected, when.sampleTime - expected < 96000 {
      // The system skipped some sound: leave a gap so later samples keep their place.
      samples.append(contentsOf: [Float](repeating: 0, count: Int(when.sampleTime - expected)))
    }
    samples.append(contentsOf: UnsafeBufferPointer(start: channel, count: frames))
    nextSampleTime = when.isSampleTimeValid ? when.sampleTime + Int64(frames) : nil
    if !announced {
      announced = true
      print("{\"started\":true,\"rate\":\(rate)}")
      fflush(stdout)
    }
  }

  func finish(to path: String) {
    lock.lock()
    defer { lock.unlock() }
    let data = samples.withUnsafeBufferPointer { Data(buffer: $0) }
    do {
      try data.write(to: URL(fileURLWithPath: path))
      var peak: Float = 0
      for v in samples { peak = max(peak, abs(v)) }
      print("{\"rate\":\(rate),\"startUnixMs\":\(startUnixMs),\"frames\":\(samples.count),\"peak\":\(peak)}")
    } catch {
      print("{\"error\":\"could not write the recording\"}")
    }
    fflush(stdout)
  }
}

func fail(_ message: String) -> Never {
  print("{\"error\":\"\(message)\"}")
  fflush(stdout)
  exit(2)
}

let arguments = CommandLine.arguments
guard arguments.count >= 3, let seconds = Double(arguments[1]), seconds > 0, seconds <= 120 else {
  fail("usage: mic-record <seconds, at most 120> <output file>")
}
let path = arguments[2]

switch AVCaptureDevice.authorizationStatus(for: .audio) {
case .authorized:
  break
case .notDetermined:
  let asked = DispatchSemaphore(value: 0)
  nonisolated(unsafe) var allowed = false
  AVCaptureDevice.requestAccess(for: .audio) {
    allowed = $0
    asked.signal()
  }
  asked.wait()
  if !allowed { fail("the microphone was not allowed") }
default:
  fail("the microphone is not allowed for this app (System Settings > Privacy & Security > Microphone)")
}

let engine = AVAudioEngine()
let input = engine.inputNode
let format = input.outputFormat(forBus: 0)
guard format.sampleRate > 0, format.channelCount > 0 else { fail("this Mac has no microphone to record from") }
let take = Take()
input.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, when in take.add(buffer, when) }
do {
  try engine.start()
} catch {
  fail("the microphone did not start")
}

// Stop when whoever started this closes its input, or when the time is up.
let done = DispatchSemaphore(value: 0)
Thread.detachNewThread {
  while readLine(strippingNewline: true) != nil {}
  done.signal()
}
_ = done.wait(timeout: .now() + seconds)
input.removeTap(onBus: 0)
engine.stop()
take.finish(to: path)
exit(0)
