// Runs the iPhone app's built-in party server (ios/JointSpeaker/PartyServer.swift)
// on a Mac, so the same virtual-room tests that check the computer server can
// check it too.
//
// Build and test from the repository root:
//   swiftc -O -parse-as-library ios/JointSpeaker/PartyServer.swift test/native/party-server-main.swift -o /tmp/party-server
//   PARTY_SERVER_BIN=/tmp/party-server npm test
//
// Usage: party-server <port> <folder with the web app> <path to hub.cjs>
//        party-server --qr <text>     (prints whether the QR code it draws reads back)

import CoreImage
import Foundation

@main
struct PartyServerMain {
  static func main() async {
    let args = CommandLine.arguments
    if args.count == 3, args[1] == "--qr" {
      exit(qrReadsBack(args[2]) ? 0 : 1)
    }
    guard args.count == 4, let port = UInt16(args[1]) else {
      print("usage: party-server <port> <web folder> <hub.cjs>")
      exit(2)
    }
    let server = PartyServer(files: .init(web: URL(fileURLWithPath: args[2]), hub: URL(fileURLWithPath: args[3])))
    guard let bound = await server.start(ports: [port]) else {
      print("Could not start on port \(port)")
      exit(1)
    }
    print("Joint Speaker is running on port \(bound). Addresses: \(PartyServer.lanAddresses())")
    setvbuf(stdout, nil, _IONBF, 0)
    while true { try? await Task.sleep(for: .seconds(3600)) }
  }

  /// Draws the QR code the server would serve, then reads it with the system's
  /// own QR reader.
  static func qrReadsBack(_ text: String) -> Bool {
    let svg = PartyServer.qrSVG(text)
    guard let size = svg.firstMatch(of: #/viewBox="0 0 (\d+) (\d+)"/#).flatMap({ Int($0.1) }) else { return false }
    let scale = 10
    let side = size * scale
    var pixels = [UInt8](repeating: 255, count: side * side)
    for match in svg.matches(of: #/M(\d+) (\d+)h(\d+)v1/#) {
      guard let x = Int(match.1), let y = Int(match.2), let run = Int(match.3) else { continue }
      for py in (y * scale)..<((y + 1) * scale) {
        for px in (x * scale)..<((x + run) * scale) { pixels[py * side + px] = 0 }
      }
    }
    guard let provider = CGDataProvider(data: Data(pixels) as CFData),
      let image = CGImage(
        width: side, height: side, bitsPerComponent: 8, bitsPerPixel: 8, bytesPerRow: side,
        space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.none.rawValue),
        provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)
    else { return false }
    let detector = CIDetector(ofType: CIDetectorTypeQRCode, context: nil, options: [CIDetectorAccuracy: CIDetectorAccuracyHigh])
    let found = detector?.features(in: CIImage(cgImage: image)).compactMap { ($0 as? CIQRCodeFeature)?.messageString } ?? []
    print(found.first == text ? "ok   QR code reads back: \(text)" : "FAIL QR code read as \(found), wanted \(text) (\(size) squares)")
    return found.first == text
  }
}
