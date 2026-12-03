import CoreImage.CIFilterBuiltins
import SwiftUI
import UIKit
import UniformTypeIdentifiers

@main
struct JointSpeakerHostApp: App {
    var body: some Scene {
        WindowGroup { HostView() }
    }
}

private struct HostView: View {
    private enum AppMode: String, CaseIterable {
        case host = "Host"
        case speaker = "Join Speaker"
    }

    private enum HostSourceKind: String, CaseIterable {
        case direct = "On this iPhone"
        case externalRelay = "External relay"
    }

    private enum MediaTab: String, CaseIterable {
        case live = "Live audio"
        case song = "Song file"
    }

    @AppStorage("relayAddress") private var relayAddress = ""
    @AppStorage("joinServerAddress") private var joinServerAddress = ""
    @AppStorage("speakerDisplayName") private var speakerDisplayName = UIDevice.current.name
    @AppStorage("speakerNudgeMs") private var savedNudgeMs: Double = 0

    @State private var appMode: AppMode = .host
    @State private var hostKind: HostSourceKind = .direct
    @State private var mediaTab: MediaTab = {
        if #available(iOS 27.0, *) {
            return .live
        }
        return .song
    }()
    @State private var room = HostRoom()
    @State private var speaker = NativeSpeaker()

    @State private var joinCode = ""
    @State private var showingInvite = false
    @State private var confirmingEnd = false
    @State private var showingGuests = false
    @State private var showingSongImporter = false
    @State private var showingSpeakerSettings = false
    @State private var copiedInvite = false
    @State private var scrubbingSong = false
    @State private var scrubValue: Double = 0

    @FocusState private var focusedField: Field?
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.scenePhase) private var scenePhase

    private enum Field {
        case relayAddress, joinAddress, joinCode, speakerName
    }

    private var isSessionActive: Bool {
        room.code != nil || room.address != nil || room.startingDirect || speaker.connected || speaker.connecting
    }

    var body: some View {
        GeometryReader { geometry in
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    if !isSessionActive {
                        modePicker
                    }

                    if appMode == .host || room.code != nil || room.address != nil || room.startingDirect {
                        hostContent
                    } else {
                        speakerContent
                    }

                    if let activeError = (appMode == .host ? room.error : speaker.error) {
                        Label(activeError, systemImage: "exclamationmark.circle")
                            .font(.footnote)
                            .foregroundStyle(Color(red: 1, green: 0.72, blue: 0.81))
                            .accessibilityElement(children: .combine)
                            .accessibilityLabel("Alert: \(activeError)")
                    }
                }
                .padding(26)
                .frame(maxWidth: 388)
                .background {
                    RoundedRectangle(cornerRadius: 32)
                        .fill(.ultraThinMaterial)
                        .overlay {
                            RoundedRectangle(cornerRadius: 32)
                                .fill(Color(red: 0.07, green: 0.04, blue: 0.16).opacity(0.78))
                        }
                }
                .overlay { RoundedRectangle(cornerRadius: 32).strokeBorder(.white.opacity(0.14)) }
                .padding(.horizontal, 18)
                .padding(.vertical, 20)
                .frame(maxWidth: .infinity, minHeight: geometry.size.height)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .background {
            LinearGradient(
                colors: [
                    Color(red: 1, green: 0.18, blue: 0.53),
                    Color(red: 0.55, green: 0.30, blue: 1),
                    Color(red: 0.30, green: 0.49, blue: 1),
                ],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
            .ignoresSafeArea()
        }
        .foregroundStyle(.white)
        .tint(.white)
        .preferredColorScheme(.dark)
        .confirmationDialog("End this party for all speakers?", isPresented: $confirmingEnd, titleVisibility: .visible) {
            Button("End party", role: .destructive) { room.endParty() }
            Button("Cancel", role: .cancel) {}
        }
        .sheet(isPresented: $showingInvite) {
            if let invite = room.invite, let code = room.code {
                inviteSheet(invite: invite, code: code)
            }
        }
        .fileImporter(
            isPresented: $showingSongImporter,
            allowedContentTypes: [.audio],
            allowsMultipleSelection: false
        ) { result in
            if case .success(let urls) = result, let first = urls.first {
                room.importSong(from: first)
            }
        }
        .onAppear {
            speaker.speakerName = speakerDisplayName
            speaker.nudgeMs = savedNudgeMs
        }
        .onChange(of: speaker.nudgeMs) { _, nudge in
            // Keeps a Timing the host's auto-tune sent across app launches.
            if savedNudgeMs != nudge { savedNudgeMs = nudge }
        }
        .onChange(of: room.code, initial: true) { _, code in
            updateIdleTimer()
            if code == nil {
                showingGuests = false
                showingInvite = false
                confirmingEnd = false
            }
        }
        .onChange(of: speaker.connected) { _, _ in
            updateIdleTimer()
        }
        .onChange(of: room.guests) { _, count in
            if count == 0 {
                showingGuests = false
            }
        }
        .onChange(of: room.error) { _, newError in
            if let newError {
                AccessibilityNotification.Announcement(newError).post()
            }
        }
        .onChange(of: speaker.error) { _, newError in
            if let newError {
                AccessibilityNotification.Announcement(newError).post()
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                updateIdleTimer()
                room.didBecomeActive()
                speaker.didBecomeActive()
            }
        }
    }

    private func updateIdleTimer() {
        UIApplication.shared.isIdleTimerDisabled = room.code != nil || speaker.connected
    }

    private var modePicker: some View {
        HStack(spacing: 6) {
            ForEach(AppMode.allCases, id: \.self) { item in
                Button {
                    focusedField = nil
                    room.clearError()
                    speaker.clearError()
                    appMode = item
                } label: {
                    Text(item.rawValue)
                        .font(.subheadline.weight(.semibold))
                        .frame(maxWidth: .infinity, minHeight: 38)
                        .foregroundStyle(appMode == item ? .black : .white)
                        .background(appMode == item ? .white : .clear, in: .capsule)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(4)
        .background(.white.opacity(0.12), in: .capsule)
    }

    // MARK: - Host Views

    @ViewBuilder private var hostContent: some View {
        if let invite = room.invite, let code = room.code {
            partyHeader(invite: invite, code: code)

            if room.isDirectHosting {
                HStack(spacing: 6) {
                    Image(systemName: "iphone.radiowaves.left.and.right")
                        .font(.caption)
                    Text("Hosting directly on this iPhone · Wi-Fi or Hotspot")
                        .font(.caption)
                }
                .foregroundStyle(.white.opacity(0.84))
            }

            if room.guests > 0 {
                DisclosureGroup(isExpanded: $showingGuests) {
                    VStack(alignment: .leading, spacing: 12) {
                        if room.guestList.isEmpty {
                            detail("Connecting speaker…")
                        } else {
                            ForEach(room.guestList) { guest in
                                LabeledContent(
                                    guest.name.isEmpty ? "Speaker" : guest.name,
                                    value: Self.guestStatus(guest)
                                )
                                .font(.subheadline)
                            }
                        }
                        Button {
                            room.testSpeakers()
                        } label: {
                            Label(
                                room.checkingSound ? "Playing test clicks…" : "Test guest speakers",
                                systemImage: "speaker.wave.2"
                            )
                        }
                        .buttonStyle(PartyPill())
                        .disabled(room.checkingSound || room.ending)
                        .accessibilityHint("Plays synchronized clicks on all guest phones")
                        if room.isDirectHosting {
                            Button {
                                room.autoTuneSpeakers()
                            } label: {
                                Label(
                                    room.tuning ? "Auto-tuning…" : "Auto-tune timing",
                                    systemImage: "waveform.badge.mic"
                                )
                            }
                            .buttonStyle(PartyPill())
                            .disabled(room.tuning || room.checkingSound || room.ending)
                            .accessibilityHint("Listens to each guest phone's clicks with this iPhone's microphone and lines up their timing")
                            detail(room.tuneReport ?? "Put guest phones next to this iPhone, volume up, then tap Auto-tune.")
                        }
                    }
                    .padding(.vertical, 8)
                } label: {
                    Text(room.guests == 1 ? "1 guest speaker" : "\(room.guests) guest speakers")
                        .frame(minHeight: 44)
                }
            } else {
                detail(room.isDirectHosting
                    ? "Waiting for guests. Share the QR code over Wi-Fi or Personal Hotspot."
                    : "Waiting for guests. Share the invite on the same Wi-Fi.")
            }

            Divider().overlay(.white.opacity(0.12))

            mediaModeSwitcher
            if mediaTab == .live {
                streamControls
            } else {
                songControls
            }

            HStack(spacing: 10) {
                Button("Invite") { showingInvite = true }
                    .buttonStyle(PartyPill())
                    .accessibilityHint("Opens QR code and invite link")
                Button("End party", role: .destructive) { confirmingEnd = true }
                    .buttonStyle(PartyPill())
                    .accessibilityHint("Disconnects all speakers and closes this party")
            }
            .disabled(room.ending)
        } else {
            hostSetup
        }
    }

    @ViewBuilder private var hostSetup: some View {
        VStack(spacing: 6) {
            Text("Joint Speaker")
                .font(.title2.weight(.semibold))
            detail("Every phone, one speaker.")
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)

        Picker("Hosting mode", selection: $hostKind) {
            ForEach(HostSourceKind.allCases, id: \.self) { kind in
                Text(kind.rawValue).tag(kind)
            }
        }
        .pickerStyle(.segmented)
        .disabled(room.address != nil || room.startingDirect)

        if hostKind == .direct {
            if room.startingDirect {
                ProgressView("Starting party on this iPhone…")
                    .frame(maxWidth: .infinity)
            } else {
                Button {
                    focusedField = nil
                    room.startDirectParty()
                } label: {
                    Label("Start party on this iPhone", systemImage: "antenna.radiowaves.left.and.right")
                }
                .buttonStyle(PartyPill(primary: true))

                detail("No computer needed. Friends scan your QR code in their browser or join from the app over Wi-Fi or Personal Hotspot.")
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: .infinity)
            }
        } else {
            VStack(alignment: .leading, spacing: 8) {
                Text("Server address")
                    .font(.subheadline.weight(.semibold))
                TextField(
                    "Server address", text: $relayAddress,
                    prompt: Text("192.168.1.20:3000").foregroundStyle(.white.opacity(0.62))
                )
                .keyboardType(.URL)
                .textContentType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.go)
                .onSubmit(connectExternalRelay)
                .onChange(of: relayAddress) { _, _ in
                    if focusedField == .relayAddress { room.clearError() }
                }
                .focused($focusedField, equals: .relayAddress)
                .padding(.horizontal, 14)
                .frame(minHeight: 48)
                .background(.white.opacity(0.12), in: .rect(cornerRadius: 14))
                .disabled(room.address != nil)
                .accessibilityHint("Enter the IP address and port shown on your computer relay")
            }

            if room.address != nil {
                ProgressView("Connecting…")
                    .frame(maxWidth: .infinity)
                Button("Cancel") { room.disconnect() }
                    .buttonStyle(PartyPill())
            } else {
                let reconnecting = room.canReconnect(to: relayAddress)
                Button(action: connectExternalRelay) {
                    Text(reconnecting ? "Reconnect" : "Start a party")
                }
                .buttonStyle(PartyPill(primary: true))
                .disabled(relayAddress.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                detail("Use the address shown under On phones (Wi-Fi) on your computer relay.")
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: .infinity)
            }
        }
    }

    private var mediaModeSwitcher: some View {
        Picker("Audio source", selection: $mediaTab) {
            ForEach(MediaTab.allCases, id: \.self) { tab in
                Text(tab.rawValue).tag(tab)
            }
        }
        .pickerStyle(.segmented)
    }

    private func connectExternalRelay() {
        focusedField = nil
        room.connect(relayAddress)
    }

    private func partyHeader(invite: URL, code: String) -> some View {
        let layout = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 14)) : AnyLayout(HStackLayout(spacing: 12))
        return layout {
            VStack(alignment: .leading, spacing: 5) {
                detail("Party code")
                Text(code)
                    .font(.largeTitle.monospaced().weight(.light))
                    .tracking(1)
                    .accessibilityLabel("Party code " + code.map(String.init).joined(separator: " "))
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Button {
                showingInvite = true
            } label: {
                RoomQRCode(invite: invite, width: 78)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Show QR code to invite phones")
        }
    }

    @ViewBuilder private var streamControls: some View {
        switch room.captureState {
        case .idle:
            Button(action: room.chooseCapture) {
                Label("Start streaming", systemImage: "waveform")
            }
            .buttonStyle(PartyPill(primary: true))
            .disabled(!room.canShare || room.ending)
            .accessibilityHint(room.canShare
                ? "Opens the system screen sharing picker to broadcast system audio"
                : "Waiting for room clock synchronization")

            if #available(iOS 27.0, *) {
                detail(room.canShare
                    ? "Choose the full display, then play audio in Spotify, Apple Music, or YouTube."
                    : "Synchronizing with the room…")
            } else {
                detail("Live system audio requires iOS 27+. Switch to Song file to play tracks from this iPhone.")
            }
        case .choosing, .starting:
            ProgressView(room.captureState == .choosing ? "Choose the full display…" : "Starting audio sharing…")
                .frame(maxWidth: .infinity)
            Button("Cancel") { room.stopCapture(notify: false) }
                .buttonStyle(PartyPill())
        case .sharing:
            HStack(spacing: 8) {
                Circle()
                    .fill(room.hasAudio ? .red : .orange)
                    .frame(width: 8, height: 8)
                    .accessibilityHidden(true)
                Text(room.hasAudio ? "Live" : "Waiting for audio")
                    .font(.headline)
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel(room.hasAudio ? "Live, streaming audio" : "Live, waiting for audio")

            if !room.hasAudio {
                detail("Press play in the app you want to share.")
            } else if room.usingOpus {
                detail("Ultra-low-latency 10 ms Opus active.")
            }

            detail("Tip: Turn down this iPhone’s volume if guest speakers are nearby.")

            Button("Stop streaming", role: .destructive) { room.stopCapture() }
                .buttonStyle(PartyPill(primary: true))
        }
    }

    @ViewBuilder private var songControls: some View {
        VStack(alignment: .leading, spacing: 14) {
            if room.uploadingSong {
                ProgressView("Preparing song…")
                    .frame(maxWidth: .infinity)
            } else if let name = room.trackName {
                VStack(alignment: .leading, spacing: 4) {
                    Text(name)
                        .font(.headline)
                        .lineLimit(2)
                    detail(room.readySubscribersDescription)
                }

                if room.songDuration > 0 {
                    VStack(spacing: 4) {
                        Slider(
                            value: Binding(
                                get: { scrubbingSong ? scrubValue : room.songPosition },
                                set: { scrubValue = $0 }
                            ),
                            in: 0 ... max(0.1, room.songDuration)
                        ) { editing in
                            if editing {
                                scrubValue = room.songPosition
                                scrubbingSong = true
                            } else {
                                scrubbingSong = false
                                room.seekSong(to: scrubValue)
                            }
                        }
                        .accessibilityLabel("Song position")

                        HStack {
                            Text(Self.formatSeconds(scrubbingSong ? scrubValue : room.songPosition))
                            Spacer()
                            Text(Self.formatSeconds(room.songDuration))
                        }
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.white.opacity(0.75))
                    }
                }

                HStack(spacing: 10) {
                    Button {
                        room.togglePlayPauseSong()
                    } label: {
                        Label(room.playingSong ? "Pause" : "Play", systemImage: room.playingSong ? "pause.fill" : "play.fill")
                    }
                    .buttonStyle(PartyPill(primary: true))

                    Button {
                        room.seekSong(to: 0)
                    } label: {
                        Image(systemName: "backward.end.fill")
                            .accessibilityLabel("Restart song")
                    }
                    .buttonStyle(PartyPill())
                    .frame(width: 62)
                }

                Toggle("Play on this iPhone", isOn: $room.playLocalAudio)
                    .font(.subheadline)

                Button {
                    showingSongImporter = true
                } label: {
                    Label("Choose another song", systemImage: "music.note")
                }
                .buttonStyle(PartyPill())
            } else {
                Button {
                    showingSongImporter = true
                } label: {
                    Label("Choose a song file", systemImage: "music.note.list")
                }
                .buttonStyle(PartyPill(primary: true))

                detail("Pick an MP3, M4A, WAV, or FLAC file for sample-locked playback across this iPhone and every guest speaker.")
            }
        }
    }

    // MARK: - Native Join Speaker Views

    @ViewBuilder private var speakerContent: some View {
        if speaker.connected, let code = speaker.roomCode {
            VStack(alignment: .leading, spacing: 16) {
                HStack(alignment: .firstTextBaseline) {
                    VStack(alignment: .leading, spacing: 4) {
                        detail("Listening to party")
                        Text(code)
                            .font(.largeTitle.monospaced().weight(.light))
                            .tracking(1)
                            .accessibilityLabel("Party code " + code.map(String.init).joined(separator: " "))
                    }
                    Spacer()
                    Text(speaker.transportDescription)
                        .font(.caption.weight(.semibold))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(.white.opacity(0.16), in: .capsule)
                }

                VStack(alignment: .leading, spacing: 6) {
                    if speaker.liveOn {
                        HStack(spacing: 8) {
                            Circle().fill(.red).frame(width: 8, height: 8)
                            Text("Live stream playing")
                                .font(.headline)
                        }
                    } else if let song = speaker.trackName {
                        Text(song)
                            .font(.headline)
                            .lineLimit(2)
                        if speaker.loadingSong {
                            detail("Loading song…")
                        } else if speaker.songDuration > 0 {
                            ProgressView(value: min(speaker.songPosition, speaker.songDuration), total: max(0.1, speaker.songDuration))
                            HStack {
                                Text(Self.formatSeconds(speaker.songPosition))
                                Spacer()
                                Text(speaker.playingSong ? "Playing" : "Paused")
                                Spacer()
                                Text(Self.formatSeconds(speaker.songDuration))
                            }
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.white.opacity(0.75))
                        }
                    } else {
                        detail(speaker.hostOnline ? "Waiting for the host to play music…" : "Host disconnected — waiting to resume…")
                    }

                    if let rtt = speaker.rttMs {
                        detail("\(speaker.speakersCount) speakers · \(rtt) ms ping\(speaker.checkingSound ? " · Sound check" : "")")
                    }
                }

                Divider().overlay(.white.opacity(0.12))

                Toggle("Mute this iPhone", isOn: $speaker.muted)
                    .font(.subheadline)

                DisclosureGroup("Speaker settings", isExpanded: $showingSpeakerSettings) {
                    VStack(alignment: .leading, spacing: 12) {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("Speaker name")
                                .font(.caption.weight(.semibold))
                            TextField("Speaker name", text: $speakerDisplayName)
                                .textInputAutocapitalization(.words)
                                .focused($focusedField, equals: .speakerName)
                                .onChange(of: speakerDisplayName) { _, newValue in
                                    speaker.speakerName = newValue
                                }
                                .padding(.horizontal, 12)
                                .frame(minHeight: 42)
                                .background(.white.opacity(0.12), in: .rect(cornerRadius: 12))
                        }

                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text("Timing")
                                    .font(.caption.weight(.semibold))
                                Spacer()
                                Text("\(Int(speaker.nudgeMs.rounded())) ms")
                                    .font(.caption.monospacedDigit())
                                if Int(speaker.nudgeMs.rounded()) != 0 {
                                    Button("Reset") {
                                        speaker.nudgeMs = 0
                                        savedNudgeMs = 0
                                    }
                                    .font(.caption.weight(.semibold))
                                }
                            }
                            Slider(
                                value: Binding(
                                    get: { speaker.nudgeMs },
                                    set: {
                                        speaker.nudgeMs = $0
                                        savedNudgeMs = $0
                                    }
                                ),
                                in: -150 ... 150,
                                step: 2
                            )
                            detail("Slide right if this iPhone sounds slightly late compared to others.")
                        }
                    }
                    .padding(.top, 8)
                }

                Button("Leave party", role: .destructive) {
                    speaker.leave()
                }
                .buttonStyle(PartyPill())
            }
        } else {
            VStack(spacing: 6) {
                Text("Join as a Speaker")
                    .font(.title2.weight(.semibold))
                detail("Native 5 ms low-latency playback over Wi-Fi or Hotspot.")
            }
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)

            VStack(alignment: .leading, spacing: 8) {
                Text("Host address or invite link")
                    .font(.subheadline.weight(.semibold))
                TextField(
                    "Host address or invite link",
                    text: $joinServerAddress,
                    prompt: Text("192.168.1.20:3000 or paste link").foregroundStyle(.white.opacity(0.62))
                )
                .keyboardType(.URL)
                .textContentType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .focused($focusedField, equals: .joinAddress)
                .onChange(of: joinServerAddress) { _, value in
                    speaker.clearError()
                    extractInviteIfPasted(value)
                }
                .padding(.horizontal, 14)
                .frame(minHeight: 48)
                .background(.white.opacity(0.12), in: .rect(cornerRadius: 14))
                .disabled(speaker.connecting)
            }

            VStack(alignment: .leading, spacing: 8) {
                Text("Party code")
                    .font(.subheadline.weight(.semibold))
                TextField(
                    "Party code",
                    text: $joinCode,
                    prompt: Text("ABCD").foregroundStyle(.white.opacity(0.62))
                )
                .textInputAutocapitalization(.characters)
                .autocorrectionDisabled()
                .font(.title3.monospaced())
                .submitLabel(.join)
                .onSubmit(joinSpeakerParty)
                .focused($focusedField, equals: .joinCode)
                .onChange(of: joinCode) { _, value in
                    speaker.clearError()
                    if value.contains("://") || value.contains("?r=") {
                        extractInviteIfPasted(value)
                    } else {
                        let letters = String(value.uppercased().filter(\.isLetter).prefix(4))
                        if letters != value { joinCode = letters }
                    }
                }
                .padding(.horizontal, 14)
                .frame(minHeight: 48)
                .background(.white.opacity(0.12), in: .rect(cornerRadius: 14))
                .disabled(speaker.connecting)
            }

            if speaker.connecting {
                ProgressView("Joining party…")
                    .frame(maxWidth: .infinity)
                Button("Cancel") { speaker.leave() }
                    .buttonStyle(PartyPill())
            } else {
                Button(action: joinSpeakerParty) {
                    Label("Join party", systemImage: "hifispeaker.2.fill")
                }
                .buttonStyle(PartyPill(primary: true))
                .disabled(joinServerAddress.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
    }

    private func extractInviteIfPasted(_ raw: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.contains("://") || trimmed.contains("?r=") || trimmed.contains("?room=") || trimmed.contains("?code=") else {
            return
        }
        let candidate = trimmed.contains("://") ? trimmed : ("http://" + trimmed)
        guard let comps = URLComponents(string: candidate), let host = comps.host, !host.isEmpty else { return }
        for item in comps.queryItems ?? [] where ["r", "room", "code"].contains(item.name.lowercased()) {
            if let code = item.value?.uppercased().filter(\.isLetter), code.count == 4 {
                joinCode = code
                let formattedHost = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
                if let port = comps.port {
                    joinServerAddress = "\(formattedHost):\(port)"
                } else if let scheme = comps.scheme {
                    joinServerAddress = "\(scheme)://\(formattedHost)"
                }
                break
            }
        }
    }

    private func joinSpeakerParty() {
        focusedField = nil
        speaker.speakerName = speakerDisplayName
        speaker.join(addressOrInvite: joinServerAddress, roomCode: joinCode)
    }

    // MARK: - Invite Sheet

    private func inviteSheet(invite: URL, code: String) -> some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 14) {
                    RoomQRCode(invite: invite, width: 232)
                    Text(code)
                        .font(.largeTitle.monospaced().weight(.light))
                        .accessibilityLabel("Party code " + code.map(String.init).joined(separator: " "))

                    if room.availableAddresses.count > 1, let selected = room.address {
                        Picker("Network address", selection: Binding(
                            get: { selected },
                            set: { room.selectInviteAddress($0) }
                        )) {
                            ForEach(room.availableAddresses, id: \.self) { url in
                                Text(Self.displayAuthority(for: url)).tag(url)
                            }
                        }
                        .pickerStyle(.menu)
                    }

                    Text("On the same Wi-Fi or Personal Hotspot, scan the QR code in any phone browser (or open Joint Speaker → Join Speaker) at \(Self.displayAuthority(for: invite)) with code \(code).")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .multilineTextAlignment(.center)

                    HStack(spacing: 12) {
                        ShareLink(item: invite) {
                            Label("Share link", systemImage: "square.and.arrow.up")
                                .frame(minHeight: 36)
                        }
                        .buttonStyle(.bordered)

                        Button {
                            UIPasteboard.general.url = invite
                            copiedInvite = true
                            Task { @MainActor in
                                try? await Task.sleep(for: .seconds(2))
                                copiedInvite = false
                            }
                        } label: {
                            Label(copiedInvite ? "Copied" : "Copy link", systemImage: copiedInvite ? "checkmark" : "doc.on.doc")
                                .frame(minHeight: 36)
                        }
                        .buttonStyle(.bordered)
                    }
                }
                .padding(26)
                .frame(maxWidth: .infinity)
            }
            .navigationTitle("Invite")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { showingInvite = false }
                }
            }
        }
    }

    private func detail(_ text: String) -> some View {
        Text(text)
            .font(.footnote)
            .foregroundStyle(.white.opacity(0.78))
    }

    private static func guestStatus(_ guest: HostRoom.Guest) -> String {
        switch guest.audio {
        case "paused":
            return "Sound paused"
        case "muted":
            return "Muted"
        default:
            if guest.directUdp == true {
                return "Direct UDP"
            }
            return "Connected"
        }
    }

    private static func formatSeconds(_ seconds: Double) -> String {
        let clamped = max(0, seconds.isFinite ? Int(seconds.rounded(.down)) : 0)
        return String(format: "%d:%02d", clamped / 60, clamped % 60)
    }

    private static func displayAuthority(for url: URL) -> String {
        let rawHost = url.host(percentEncoded: false) ?? url.host ?? ""
        let stripped = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        let formattedHost = stripped.contains(":") ? "[\(stripped)]" : stripped
        if let port = url.port {
            return "\(formattedHost):\(port)"
        }
        return formattedHost
    }
}

private struct PartyPill: ButtonStyle {
    var primary = false
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            .multilineTextAlignment(.center)
            .padding(.vertical, 8)
            .padding(.horizontal, 13)
            .frame(maxWidth: .infinity, minHeight: 48)
            .foregroundStyle(primary ? .black : .white)
            .background(primary ? .white : .white.opacity(0.14), in: .capsule)
            .opacity(!enabled ? 0.5 : (configuration.isPressed ? 0.75 : 1))
    }
}

private struct RoomQRCode: View {
    private static let context = CIContext()

    let invite: URL
    let width: CGFloat
    @State private var image: CGImage?

    var body: some View {
        Color.white
            .aspectRatio(1, contentMode: .fit)
            .frame(maxWidth: width)
            .overlay {
                if let image {
                    Image(decorative: image, scale: 1)
                        .interpolation(.none)
                        .resizable()
                        .scaledToFit()
                }
            }
            .padding(10)
            .background(.white, in: .rect(cornerRadius: 14))
            .accessibilityHidden(true)
            .onChange(of: invite, initial: true) {
                image = Self.makeImage(invite)
            }
    }

    private static func makeImage(_ invite: URL) -> CGImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(invite.absoluteString.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage else { return nil }
        return Self.context.createCGImage(output, from: output.extent)
    }
}
