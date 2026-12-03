import CoreImage
import CryptoKit
import Foundation
import JavaScriptCore
import Network
import os

/// The party server, inside the iPhone app — so a party needs no computer and
/// no internet. Friends' phones connect straight to this iPhone over Wi-Fi or
/// its Personal Hotspot.
///
/// It does two jobs:
///   - a small web server: the party page, QR codes, song upload and download;
///   - the connections (WebSockets) every phone keeps open during a party.
/// What a party *decides* (rooms, the shared clock, the live relay, Auto-sync)
/// is not written here: that is hub.cjs, the same file the computer server
/// runs, loaded into JavaScriptCore. This class only carries bytes for it.
///
/// Everything runs on one queue, so nothing here needs a lock.
nonisolated final class PartyServer: @unchecked Sendable {
  /// Where the web app's files and hub.cjs are.
  struct Files: Sendable {
    var web: URL
    var hub: URL
  }

  private let files: Files
  private let queue = DispatchQueue(label: "JointSpeaker.server")
  private let log = Logger(subsystem: "JointSpeaker", category: "server")
  private var listener: NWListener?
  private var context: JSContext?
  private var bridge: JSValue?
  private var peers: [Int: Peer] = [:]
  /// Other devices that have reached this server, for the diagnostics page.
  private var visitors: [String: (requests: Int, last: String, at: Date)] = [:]
  private var nextPeer = 1
  private var liveFrame: Data?  // the live packet being passed around right now
  private var tracks: [String: Data] = [:]  // song id -> bytes
  private var timers: [Int: (fn: JSValue, ms: Double, repeats: Bool)] = [:]
  private var nextTimer = 1
  private var port: UInt16 = 0
  // The shared clock: wall-clock milliseconds that never jump.
  private let clockBase = Date().timeIntervalSince1970 * 1000 - Double(DispatchTime.now().uptimeNanoseconds) / 1e6

  private static let maxMessageBytes = 256 * 1024  // a live packet is a few KB
  private static let maxBacklogBytes = 1 << 20

  /// The diagnostics page (`/debug`), for finding sync problems on a real
  /// iPhone from a computer on the same network. Only served when these are
  /// set, which the app does in debug builds only.
  /// `debugInfo` returns extra facts as JSON; `debugAction` runs a named
  /// measurement and answers with JSON when it is done.
  private let debugInfo: (@Sendable () -> String)?
  private let debugAction: (@Sendable (_ name: String, _ query: [String: String], _ done: @escaping @Sendable (String) -> Void) -> Void)?

  init(
    files: Files, debugInfo: (@Sendable () -> String)? = nil,
    debugAction: (@Sendable (String, [String: String], @escaping @Sendable (String) -> Void) -> Void)? = nil
  ) {
    self.files = files
    self.debugInfo = debugInfo
    self.debugAction = debugAction
  }

  /// Starts listening on the first free port of `ports`. Returns it, or nil.
  func start(ports: [UInt16]) async -> UInt16? {
    await withCheckedContinuation { done in
      queue.async {
        guard self.loadHub() else { return done.resume(returning: nil) }
        self.listen(ports[...]) { port in
          if port != nil {
            self.every(15_000) { [unowned self] in
              self.bridge?.invokeMethod("sweep", withArguments: [])
              let kept = Set(self.bridge?.invokeMethod("trackIds", withArguments: [])?.toArray() as? [String] ?? [])
              self.tracks = self.tracks.filter { kept.contains($0.key) }
            }
          }
          done.resume(returning: port)
        }
      }
    }
  }

  private func listen(_ ports: ArraySlice<UInt16>, done: @escaping @Sendable (UInt16?) -> Void) {
    guard let port = ports.first, let endpoint = NWEndpoint.Port(rawValue: port) else { return done(nil) }
    let parameters = NWParameters.tcp
    parameters.allowLocalEndpointReuse = true
    guard let listener = try? NWListener(using: parameters, on: endpoint) else {
      return listen(ports.dropFirst(), done: done)
    }
    listener.newConnectionHandler = { [unowned self] connection in self.accept(connection) }
    let settled = Flag()
    listener.stateUpdateHandler = { [unowned self] state in
      switch state {
      case .ready:
        if !settled.on {
          settled.on = true
          self.port = port
          self.listener = listener
          done(port)
        }
      case .failed, .cancelled:
        if !settled.on {
          settled.on = true
          listener.cancel()
          self.listen(ports.dropFirst(), done: done)  // that port is taken: try the next
        }
      default:
        break
      }
    }
    listener.start(queue: queue)
  }

  private final class Flag: @unchecked Sendable {
    var on = false
  }

  // MARK: The party logic (hub.cjs in JavaScriptCore)

  private func loadHub() -> Bool {
    guard let source = try? String(contentsOf: files.hub, encoding: .utf8), let context = JSContext() else {
      log.error("Can't load the party logic (hub.cjs)")
      return false
    }
    context.exceptionHandler = { [log] _, exception in
      log.error("Party logic error: \(exception?.toString() ?? "?", privacy: .public)")
    }

    // What the hub asks this side to do.
    let native = JSValue(newObjectIn: context)!
    let send: @convention(block) (Int, String) -> Void = { [unowned self] id, text in
      self.send(to: id, opcode: 1, payload: Data(text.utf8))
    }
    let sendBinary: @convention(block) (Int) -> Void = { [unowned self] id in
      if let frame = self.liveFrame, let peer = self.peers[id] { self.write(frame, to: peer) }
    }
    let close: @convention(block) (Int, Int) -> Void = { [unowned self] id, code in
      if let peer = self.peers[id] { self.drop(peer, code: code) }
    }
    let buffered: @convention(block) (Int) -> Int = { [unowned self] id in self.peers[id]?.pending ?? 0 }
    let ping: @convention(block) (Int) -> Void = { [unowned self] id in self.send(to: id, opcode: 9, payload: Data()) }
    let now: @convention(block) () -> Double = { [unowned self] in self.now() }
    let randomInt: @convention(block) (Int) -> Int = { n in Int.random(in: 0..<max(1, n)) }
    let randomHex: @convention(block) (Int) -> String = { bytes in
      (0..<max(1, bytes)).map { _ in String(format: "%02x", UInt8.random(in: 0...255)) }.joined()
    }
    let uuid: @convention(block) () -> String = { UUID().uuidString.lowercased() }
    let logLine: @convention(block) (JSValue) -> Void = { [log] line in
      log.info("\(line.toString() ?? "", privacy: .public)")
    }
    for (name, block): (String, Any) in [
      ("send", send), ("sendBinary", sendBinary), ("close", close), ("buffered", buffered), ("ping", ping),
      ("now", now), ("randomInt", randomInt), ("randomHex", randomHex), ("uuid", uuid), ("log", logLine),
    ] {
      native.setObject(block, forKeyedSubscript: name as NSString)
    }
    context.setObject(native, forKeyedSubscript: "__native" as NSString)

    // The hub schedules things (a pause in Auto-sync, the member list) with timers.
    let setTimeout: @convention(block) (JSValue, Double) -> Int = { [unowned self] fn, ms in
      self.addTimer(fn, ms: ms, repeats: false)
    }
    let setInterval: @convention(block) (JSValue, Double) -> Int = { [unowned self] fn, ms in
      self.addTimer(fn, ms: ms, repeats: true)
    }
    let clearTimer: @convention(block) (JSValue) -> Void = { [unowned self] id in
      if id.isNumber { self.timers[Int(id.toInt32())] = nil }
    }
    context.setObject(setTimeout, forKeyedSubscript: "setTimeout" as NSString)
    context.setObject(setInterval, forKeyedSubscript: "setInterval" as NSString)
    context.setObject(clearTimer, forKeyedSubscript: "clearTimeout" as NSString)
    context.setObject(clearTimer, forKeyedSubscript: "clearInterval" as NSString)

    context.evaluateScript("var module = { exports: {} };")
    context.evaluateScript(source, withSourceURL: files.hub)
    // One iPhone hosts a handful of parties at most; songs share its memory.
    context.evaluateScript(
      """
      var __hub = module.exports.createHub({
        now: __native.now, randomInt: __native.randomInt, randomHex: __native.randomHex, uuid: __native.uuid,
        log: function () { __native.log(Array.prototype.join.call(arguments, ' ')); },
        limits: { maxRooms: 8, roomsPerIpPerHour: 1000, maxTotalUploadBytes: 160 * 1024 * 1024 },
      });
      var __bridge = module.exports.createBridge(__hub, __native);
      """)
    guard let bridge = context.objectForKeyedSubscript("__bridge"), bridge.isObject else {
      log.error("The party logic didn't start")
      return false
    }
    self.context = context
    self.bridge = bridge
    return true
  }

  private func now() -> Double {
    clockBase + Double(DispatchTime.now().uptimeNanoseconds) / 1e6
  }

  private func addTimer(_ fn: JSValue, ms: Double, repeats: Bool) -> Int {
    let id = nextTimer
    nextTimer += 1
    timers[id] = (fn, max(0, ms.isFinite ? ms : 0), repeats)
    arm(id)
    return id
  }

  private func arm(_ id: Int) {
    guard let timer = timers[id] else { return }
    queue.asyncAfter(deadline: .now() + timer.ms / 1000) { [weak self] in
      guard let self, let timer = self.timers[id] else { return }
      if timer.repeats { self.arm(id) } else { self.timers[id] = nil }
      timer.fn.call(withArguments: [])
    }
  }

  private func every(_ ms: Int, _ work: @escaping @Sendable () -> Void) {
    queue.asyncAfter(deadline: .now() + .milliseconds(ms)) { [weak self] in
      guard let self, self.listener != nil else { return }
      work()
      self.every(ms, work)
    }
  }

  // MARK: Connections

  private final class Peer: @unchecked Sendable {
    let id: Int
    let connection: NWConnection
    var inbox = Data()
    var isSocket = false
    var pending = 0  // bytes handed to the network, not yet sent
    var gone = false
    var parts: (opcode: UInt8, data: Data)?  // a message arriving in pieces
    var upload: Upload?

    init(id: Int, connection: NWConnection) {
      self.id = id
      self.connection = connection
    }
  }

  private struct Upload {
    var room: String
    var name: String
    var type: String
    var length: Int
  }

  private func accept(_ connection: NWConnection) {
    let peer = Peer(id: nextPeer, connection: connection)
    nextPeer += 1
    peers[peer.id] = peer
    connection.stateUpdateHandler = { [weak self, weak peer] state in
      guard let self, let peer else { return }
      switch state {
      case .failed, .cancelled: self.forget(peer)
      default: break
      }
    }
    connection.start(queue: queue)
    read(peer)
  }

  private func read(_ peer: Peer) {
    peer.connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 16) { [weak self, weak peer] data, _, done, error in
      guard let self, let peer, !peer.gone else { return }
      if let data, !data.isEmpty {
        peer.inbox.append(data)
        if peer.isSocket { self.readFrames(peer) } else { self.readRequest(peer) }
      }
      if done || error != nil { return self.drop(peer, code: 0) }
      self.read(peer)
    }
  }

  private func write(_ data: Data, to peer: Peer, thenClose: Bool = false) {
    guard !peer.gone else { return }
    peer.pending += data.count
    peer.connection.send(content: data, completion: .contentProcessed { [weak self, weak peer] _ in
      guard let peer else { return }
      peer.pending -= data.count
      if thenClose { self?.drop(peer, code: 0) }
    })
  }

  /// Closes a connection. A code above 0 says goodbye the WebSocket way first.
  private func drop(_ peer: Peer, code: Int) {
    guard !peer.gone else { return }
    if peer.isSocket, code > 0 {
      var payload = Data()
      payload.append(UInt8(code >> 8 & 0xff))
      payload.append(UInt8(code & 0xff))
      peer.connection.send(content: Self.frame(opcode: 8, payload: payload), completion: .idempotent)
    }
    forget(peer)
    peer.connection.cancel()
  }

  private func forget(_ peer: Peer) {
    guard !peer.gone else { return }
    peer.gone = true
    peers[peer.id] = nil
    if peer.isSocket { bridge?.invokeMethod("closed", withArguments: [peer.id]) }
  }

  // MARK: Web requests

  /// Remembers that another device reached this server (not this iPhone's own
  /// page). When a friend "can't join", this shows whether their phone ever
  /// got here: if it did not, the network between the phones is the problem.
  private func noteVisitor(_ peer: Peer, _ what: String) {
    guard case .hostPort(let host, _) = peer.connection.endpoint else { return }
    let address = "\(host)"
    if address.hasSuffix("127.0.0.1") || address == "::1" || address.hasPrefix("localhost") { return }
    if visitors[address] == nil, visitors.count >= 64 { return }
    visitors[address] = ((visitors[address]?.requests ?? 0) + 1, what, Date())
  }

  private func readRequest(_ peer: Peer) {
    if let upload = peer.upload { return continueUpload(peer, upload) }
    guard let end = peer.inbox.range(of: Data("\r\n\r\n".utf8)) else {
      if peer.inbox.count > 16384 { drop(peer, code: 0) }
      return
    }
    let head = String(decoding: peer.inbox[peer.inbox.startIndex..<end.lowerBound], as: UTF8.self)
    peer.inbox = Data(peer.inbox[end.upperBound...])
    var lines = head.components(separatedBy: "\r\n")
    let request = lines.removeFirst().split(separator: " ")
    guard request.count >= 2, let url = URLComponents(string: "http://localhost" + request[1]) else {
      return respond(peer, 400, "text/plain", Data("Bad request".utf8))
    }
    var headers: [String: String] = [:]
    for line in lines {
      guard let colon = line.firstIndex(of: ":") else { continue }
      headers[line[..<colon].lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
    }
    let method = String(request[0])
    let path = url.path
    if debugInfo != nil { noteVisitor(peer, "\(method) \(path)") }
    let query = { (name: String) in url.queryItems?.first { $0.name == name }?.value ?? "" }

    if path == "/ws", headers["upgrade"]?.lowercased() == "websocket", let key = headers["sec-websocket-key"] {
      let accept = Data(Insecure.SHA1.hash(data: Data((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8))).base64EncodedString()
      write(
        Data("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\n\r\n".utf8),
        to: peer)
      peer.isSocket = true
      var address = "unknown"
      if case .hostPort(let host, _) = peer.connection.endpoint { address = "\(host)" }
      bridge?.invokeMethod("open", withArguments: [peer.id, address])
      return readFrames(peer)
    }

    if method == "POST", path == "/api/upload" {
      let length = Int(headers["content-length"] ?? "") ?? 0
      let reply = bridge?.invokeMethod("uploadBudget", withArguments: [query("room"), headers["x-host-key"] ?? "", length])
      guard let text = reply?.toString(), let check = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any],
        let status = check["status"] as? Int
      else { return respondJSON(peer, 500, ["error": "Server error"]) }
      guard status == 200, let budget = check["budget"] as? Int else {
        return respondJSON(peer, status, ["error": check["error"] as? String ?? "Not allowed"])
      }
      // The hub allows the song in principle; is there room for it right now?
      if length > budget {
        let busy = check["busy"] as? [String: Any]
        return respondJSON(peer, busy?["status"] as? Int ?? 503, ["error": busy?["error"] as? String ?? "Server is busy."])
      }
      let upload = Upload(
        room: query("room"), name: query("name"), type: headers["content-type"] ?? "application/octet-stream", length: length)
      peer.upload = upload
      return continueUpload(peer, upload)
    }

    guard method == "GET" || method == "HEAD" else { return respond(peer, 405, "text/plain", Data()) }
    let headOnly = method == "HEAD"
    switch path {
    case "/api/info":
      respondJSON(peer, 200, ["lan": Self.lanAddresses().map { "http://\($0):\(port)" }, "port": Int(port)])
    case "/healthz":
      respondJSON(peer, 200, ["ok": true])
    case "/debug" where debugInfo != nil:
      let hub = bridge?.invokeMethod("debug", withArguments: [])?.toString() ?? "[]"
      let seen = visitors.sorted { $0.value.at > $1.value.at }.map {
        ["address": $0.key, "requests": $0.value.requests, "last": $0.value.last, "secondsAgo": Int(Date().timeIntervalSince($0.value.at))] as [String: Any]
      }
      let visitorsJSON = (try? JSONSerialization.data(withJSONObject: seen)).map { String(decoding: $0, as: UTF8.self) } ?? "[]"
      respond(
        peer, 200, "application/json",
        Data("{\"hub\":\(hub),\"app\":\(debugInfo?() ?? "{}"),\"visitors\":\(visitorsJSON)}".utf8), cache: "no-store")
    case let p where p.hasPrefix("/debug/") && debugAction != nil:
      var params: [String: String] = [:]
      for item in url.queryItems ?? [] { params[item.name] = item.value ?? "" }
      debugAction?(String(p.dropFirst("/debug/".count)), params) { [weak self, weak peer] answer in
        guard let self, let peer else { return }
        self.queue.async { self.respond(peer, 200, "application/json", Data(answer.utf8), cache: "no-store") }
      }
    case "/qr.svg":
      respond(peer, 200, "image/svg+xml", Data(Self.qrSVG(String(query("text").prefix(300))).utf8), cache: "no-store")
    case let p where p.hasPrefix("/track/"):
      let bits = p.split(separator: "/")
      guard bits.count == 3, let id = Optional(String(bits[2])), let data = tracks[id],
        let type = bridge?.invokeMethod("track", withArguments: [String(bits[1]), id]), type.isString
      else { return respond(peer, 404, "text/plain", Data()) }
      respond(peer, 200, type.toString(), data, cache: "private, max-age=3600", headOnly: headOnly)
    default:
      // The web app's files all sit in one folder.
      let name = path == "/" ? "index.html" : String(path.dropFirst())
      guard !name.contains("/"), !name.hasPrefix("."), let data = try? Data(contentsOf: files.web.appendingPathComponent(name)) else {
        return respond(peer, 404, "text/plain", Data("Not found".utf8))
      }
      respond(peer, 200, Self.contentType(name), data, headOnly: headOnly)
    }
  }

  private func continueUpload(_ peer: Peer, _ upload: Upload) {
    guard peer.inbox.count >= upload.length else { return }
    peer.upload = nil
    guard upload.length > 0 else { return respondJSON(peer, 400, ["error": "That file is empty"]) }
    let data = Data(peer.inbox.prefix(upload.length))
    peer.inbox = Data()
    let id = bridge?.invokeMethod("setTrack", withArguments: [upload.room, upload.name, upload.type, data.count])
    guard let id, id.isString, let name = id.toString() else { return respondJSON(peer, 403, ["error": "Only the host can add songs"]) }
    tracks[name] = data
    respondJSON(peer, 200, ["id": name])
  }

  private func respondJSON(_ peer: Peer, _ status: Int, _ body: [String: Any]) {
    let data = (try? JSONSerialization.data(withJSONObject: body)) ?? Data("{}".utf8)
    respond(peer, status, "application/json", data, cache: "no-store")
  }

  private func respond(
    _ peer: Peer, _ status: Int, _ type: String, _ body: Data, cache: String = "no-cache", headOnly: Bool = false
  ) {
    let reasons = [200: "OK", 400: "Bad Request", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 413: "Payload Too Large", 503: "Service Unavailable"]
    var out = Data(
      "HTTP/1.1 \(status) \(reasons[status] ?? "Error")\r\nContent-Type: \(type)\r\nContent-Length: \(body.count)\r\nCache-Control: \(cache)\r\nConnection: close\r\n\r\n"
        .utf8)
    if !headOnly { out.append(body) }
    write(out, to: peer, thenClose: true)
  }

  private static func contentType(_ name: String) -> String {
    switch (name as NSString).pathExtension {
    case "html": "text/html; charset=utf-8"
    case "js": "text/javascript; charset=utf-8"
    case "css": "text/css; charset=utf-8"
    case "svg": "image/svg+xml"
    case "png": "image/png"
    case "json": "application/json"
    case "webmanifest": "application/manifest+json"
    default: "application/octet-stream"
    }
  }

  // MARK: WebSocket messages

  private func readFrames(_ peer: Peer) {
    while !peer.gone {
      let bytes = peer.inbox
      guard bytes.count >= 2 else { return }
      let b0 = bytes[bytes.startIndex]
      let b1 = bytes[bytes.startIndex + 1]
      var length = Int(b1 & 0x7f)
      var offset = 2
      if length == 126 {
        guard bytes.count >= 4 else { return }
        length = Int(bytes[bytes.startIndex + 2]) << 8 | Int(bytes[bytes.startIndex + 3])
        offset = 4
      } else if length == 127 {
        guard bytes.count >= 10 else { return }
        length = 0
        for i in 2..<10 { length = length << 8 | Int(bytes[bytes.startIndex + i]) }
        offset = 10
      }
      guard length <= Self.maxMessageBytes else { return drop(peer, code: 1009) }
      let masked = b1 & 0x80 != 0
      let total = offset + (masked ? 4 : 0) + length
      guard bytes.count >= total else { return }
      var payload = Data(bytes[(bytes.startIndex + total - length)..<(bytes.startIndex + total)])
      if masked {
        let mask = [UInt8](bytes[(bytes.startIndex + offset)..<(bytes.startIndex + offset + 4)])
        payload.withUnsafeMutableBytes { raw in
          for i in 0..<raw.count { raw[i] ^= mask[i & 3] }
        }
      }
      peer.inbox = Data(bytes[(bytes.startIndex + total)...])

      let final = b0 & 0x80 != 0
      var opcode = b0 & 0x0f
      if opcode == 0 {  // the next piece of a message
        guard var parts = peer.parts else { return drop(peer, code: 1002) }
        parts.data.append(payload)
        guard parts.data.count <= Self.maxMessageBytes else { return drop(peer, code: 1009) }
        peer.parts = final ? nil : parts
        guard final else { continue }
        opcode = parts.opcode
        payload = parts.data
      } else if !final, opcode < 8 {
        peer.parts = (opcode, payload)
        continue
      }
      switch opcode {
      case 1:
        bridge?.invokeMethod("text", withArguments: [peer.id, String(decoding: payload, as: UTF8.self)])
      case 2:
        // Live sound: the hub says who gets it; the bytes never enter JavaScript.
        liveFrame = Self.frame(opcode: 2, payload: payload)
        bridge?.invokeMethod("binary", withArguments: [peer.id])
        liveFrame = nil
      case 8:
        return drop(peer, code: 1000)
      case 9:
        write(Self.frame(opcode: 10, payload: payload), to: peer)
      case 10:
        bridge?.invokeMethod("pong", withArguments: [peer.id])
      default:
        break
      }
    }
  }

  private func send(to id: Int, opcode: UInt8, payload: Data) {
    guard let peer = peers[id], peer.isSocket else { return }
    write(Self.frame(opcode: opcode, payload: payload), to: peer)
  }

  private static func frame(opcode: UInt8, payload: Data) -> Data {
    var out = Data(capacity: payload.count + 10)
    out.append(0x80 | opcode)
    if payload.count < 126 {
      out.append(UInt8(payload.count))
    } else if payload.count < 65536 {
      out.append(126)
      out.append(UInt8(payload.count >> 8))
      out.append(UInt8(payload.count & 0xff))
    } else {
      out.append(127)
      for shift in stride(from: 56, through: 0, by: -8) { out.append(UInt8(payload.count >> shift & 0xff)) }
    }
    out.append(payload)
    return out
  }

  // MARK: Addresses and QR codes

  /// This iPhone's addresses that other phones can reach: Wi-Fi first, then
  /// its Personal Hotspot.
  static func lanAddresses() -> [String] {
    var found: [(name: String, address: String)] = []
    var list: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&list) == 0 else { return [] }
    defer { freeifaddrs(list) }
    var cursor = list
    while let entry = cursor?.pointee {
      defer { cursor = entry.ifa_next }
      guard let addr = entry.ifa_addr, addr.pointee.sa_family == UInt8(AF_INET),
        entry.ifa_flags & UInt32(IFF_UP) != 0, entry.ifa_flags & UInt32(IFF_LOOPBACK) == 0
      else { continue }
      let name = String(cString: entry.ifa_name)
      guard name.hasPrefix("en") || name.hasPrefix("bridge") else { continue }  // not mobile data, not VPNs
      var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
      guard getnameinfo(addr, socklen_t(addr.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 else { continue }
      let address = String(decoding: host.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self)
      if !address.hasPrefix("169.254.") { found.append((name, address)) }
    }
    return found.sorted { ($0.name.hasPrefix("en") ? 0 : 1, $0.name) < ($1.name.hasPrefix("en") ? 0 : 1, $1.name) }.map(\.address)
  }

  /// A QR code as an SVG picture: dark squares on a clear background.
  static func qrSVG(_ text: String) -> String {
    let empty = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 1 1\"/>"
    guard let filter = CIFilter(name: "CIQRCodeGenerator") else { return empty }
    filter.setValue(Data(text.utf8), forKey: "inputMessage")
    filter.setValue("M", forKey: "inputCorrectionLevel")
    guard let image = filter.outputImage,
      let cg = CIContext(options: [.useSoftwareRenderer: true]).createCGImage(image, from: image.extent)
    else { return empty }
    let w = cg.width
    let h = cg.height
    var gray = [UInt8](repeating: 255, count: w * h)
    guard
      let bitmap = CGContext(
        data: &gray, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w, space: CGColorSpaceCreateDeviceGray(),
        bitmapInfo: CGImageAlphaInfo.none.rawValue)
    else { return empty }
    bitmap.interpolationQuality = .none
    bitmap.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
    // Trim the blank edge, then put one square of margin back.
    var minX = w, minY = h, maxX = -1, maxY = -1
    for y in 0..<h {
      for x in 0..<w where gray[y * w + x] < 128 {
        minX = min(minX, x); maxX = max(maxX, x); minY = min(minY, y); maxY = max(maxY, y)
      }
    }
    guard maxX >= minX else { return empty }
    var path = ""
    for y in minY...maxY {
      var x = minX
      while x <= maxX {
        guard gray[y * w + x] < 128 else { x += 1; continue }
        var run = 1
        while x + run <= maxX, gray[y * w + x + run] < 128 { run += 1 }
        path += "M\(x - minX + 1) \(y - minY + 1)h\(run)v1h-\(run)z"
        x += run
      }
    }
    let size = max(maxX - minX, maxY - minY) + 3
    return "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 \(size) \(size)\" shape-rendering=\"crispEdges\"><path fill=\"#0E0B2B\" d=\"\(path)\"/></svg>"
  }
}
