import AppKit
import AVFoundation
import Combine
import Foundation
import UserNotifications

@MainActor
final class AppModel: ObservableObject {
    enum SessionState: Equatable {
        case idle
        case preparing
        case recording
        case error(String)
    }

    enum TranscriptionProgress: Equatable {
        case none
        case uploading
        case processing
        case completed
        case failed(String)
    }

    @Published private(set) var sessionState: SessionState = .idle
    @Published private(set) var statusMessage = "Ready"
    @Published private(set) var micLevel: Float = 0
    /// Set while a capture source is lost during recording; shown in the floating panel.
    @Published private(set) var captureWarning: String?
    @Published private(set) var systemLevel: Float = 0
    @Published private(set) var recordingDuration: TimeInterval = 0
    @Published private(set) var permissionStatus: PermissionStatus
    @Published var recordings: [Recording]
    @Published private(set) var activeTranscription: TranscriptionProgress = .none
    @Published var recordingName = ""
    @Published private(set) var isSavingRecording = false
    @Published var repairingRecordingIDs: Set<UUID> = []
    @Published private(set) var screenshotCount = 0
    /// Bumped whenever the search index changes, so the UI can refresh search results.
    @Published private(set) var searchIndexVersion = 0

    /// Transcript text cached in memory (loaded off the main thread); used only to build the search index.
    private var transcriptCache: [UUID: String] = [:]
    /// Lowercased search haystack per recording id (date, name, folder, status, duration, transcript).
    /// Built off the main thread so typing in the search box never does heavy work on the main thread.
    private(set) var searchIndex: [UUID: String] = [:] {
        didSet { searchIndexVersion &+= 1 }
    }

    let settings: SettingsStore
    let transcriptionStats = TranscriptionStatsStore()
    let liveTranscription = LiveTranscriptionService()
    let liveNotes = LiveNotesService()
    /// Recordings whose notes are being written right now.
    @Published private(set) var writingNotes: Set<UUID> = []
    private var audioStartedAt = Date()
    /// Last words and final notes of the previous recording, still on their way.
    private var finishingLive: Task<Void, Never>?

    var showMainWindow: (() -> Void)?
    var showFloatingPanel: (() -> Void)?
    var hideFloatingPanel: (() -> Void)?

    private let permissions: PermissionManager
    private let recordingStore: RecordingStore
    let audioRecorder: AudioRecorder
    private let assemblyAI: AssemblyAIClient
    private let soundPlayer = SoundEffectPlayer()
    private var recordingStartedAt: Date?
    private var durationTimer: Timer?
    private var currentScreenshots: [Screenshot] = []
    private var screenshotWindow: ScreenshotSelectionWindow?
    private var searchCancellables = Set<AnyCancellable>()

    init(
        settings: SettingsStore,
        permissions: PermissionManager,
        recordingStore: RecordingStore,
        audioRecorder: AudioRecorder,
        assemblyAI: AssemblyAIClient
    ) {
        self.settings = settings
        self.permissions = permissions
        self.recordingStore = recordingStore
        self.audioRecorder = audioRecorder
        self.assemblyAI = assemblyAI
        self.permissionStatus = permissions.currentStatus()
        self.recordings = recordingStore.load()

        // Reset transcriptions stuck in uploading/processing from a previous session
        var didReset = false
        for i in recordings.indices {
            if recordings[i].transcriptionStatus == .uploading || recordings[i].transcriptionStatus == .processing {
                recordings[i].transcriptionStatus = .none
                recordings[i].transcriptionError = nil
                didReset = true
            }
        }
        if didReset {
            recordingStore.save(recordings)
        }

        // Recover orphaned recording folders not registered in recordings.json
        recoverOrphanedRecordings()

        audioRecorder.onMicLevel = { [weak self] level in
            Task { @MainActor [weak self] in
                self?.micLevel = level
            }
        }
        audioRecorder.onSystemLevel = { [weak self] level in
            Task { @MainActor [weak self] in
                self?.systemLevel = level
            }
        }
        audioRecorder.onMicPCM = { [live = liveTranscription] in live.ingestMic($0) }
        audioRecorder.onSystemSampleBuffer = { [live = liveTranscription] in live.ingestSystem($0) }
        audioRecorder.onCaptureProblem = { [weak self] message in
            self?.captureWarning = message
            if let message { Self.postCaptureNotification(message) }
        }

        NotificationCenter.default.addObserver(
            forName: NSApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.refreshPermissions()
        }

        // Keep the search index in sync with recordings (rename, import, delete, transcription)
        // by rebuilding it off the main thread whenever recordings change.
        $recordings
            .debounce(for: .milliseconds(200), scheduler: DispatchQueue.main)
            .sink { [weak self] _ in self?.rebuildSearchIndex() }
            .store(in: &searchCancellables)

        // Warm the search index off the main thread so the search box is responsive
        // immediately, no matter how many recordings exist.
        preloadSearchData()
    }

    /// Scan Recordings directory for folders not tracked in recordings.json and recover them
    private func recoverOrphanedRecordings() {
        let recordingsDir = Recording.recordingsDirectory
        let fm = FileManager.default
        guard let folders = try? fm.contentsOfDirectory(at: recordingsDir, includingPropertiesForKeys: [.isDirectoryKey]) else { return }

        let knownFolders = Set(recordings.compactMap(\.folderName))
        var didRecover = false

        for folderURL in folders {
            guard (try? folderURL.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true else { continue }
            let folderName = folderURL.lastPathComponent

            // Skip if already known
            guard !knownFolders.contains(folderName) else { continue }

            // Check if it has recording.m4a or chunk files
            let audioURL = folderURL.appendingPathComponent("recording.m4a")
            let hasAudio = fm.fileExists(atPath: audioURL.path)
            let hasChunks = (try? fm.contentsOfDirectory(at: folderURL, includingPropertiesForKeys: nil))?
                .contains(where: { $0.lastPathComponent.hasPrefix("chunk") && $0.pathExtension == "m4a" }) ?? false

            guard hasAudio || hasChunks else { continue }

            // Parse date from folder name (format: "2026-04-01_15-31-03")
            let dateFormatter = DateFormatter()
            dateFormatter.dateFormat = "yyyy-MM-dd_HH-mm-ss"
            let createdAt = dateFormatter.date(from: folderName) ?? Date()

            // Get duration from audio file or estimate from chunks
            var duration: Double = 0
            if hasAudio {
                // Use AVAudioFile for synchronous duration reading
                if let audioFile = try? AVAudioFile(forReading: audioURL) {
                    duration = Double(audioFile.length) / audioFile.fileFormat.sampleRate
                }
            }
            if duration <= 0 && hasChunks {
                // Estimate: ~60 seconds per chunk
                let chunkCount = (try? fm.contentsOfDirectory(at: folderURL, includingPropertiesForKeys: nil))?
                    .filter({ $0.lastPathComponent.hasPrefix("chunk") && $0.pathExtension == "m4a" }).count ?? 0
                duration = Double(chunkCount) * 60.0
            }

            let recording = Recording(
                id: UUID(),
                createdAt: createdAt,
                durationSeconds: duration,
                audioFileName: "recording.m4a",
                folderName: folderName,
                name: nil,
                transcriptionFileName: nil,
                transcriptionStatus: .none,
                transcriptionModel: nil,
                speakerCount: nil
            )

            recordings.append(recording)
            didRecover = true
        }

        if didRecover {
            // Sort by date descending
            recordings.sort { $0.createdAt > $1.createdAt }
            recordingStore.save(recordings)
        }
    }

    func refreshPermissions() {
        permissionStatus = permissions.currentStatus()
        MemoisDebugLog.shared.write("refreshPermissions mic=\(permissionStatus.microphoneGranted) screen=\(permissionStatus.screenRecordingGranted)")

        // Only Microphone is mandatory to record. Screen Recording is
        // best-effort: if missing we still record (mic-only) and surface a
        // non-blocking notice. The global shortcut uses Carbon HotKey and
        // doesn't require any TCC permission.
        if !permissionStatus.microphoneGranted {
            sessionState = .error("Microphone access required")
            statusMessage = "Microphone access required"
        } else {
            if case .error = sessionState {
                sessionState = .idle
            }
            if !permissionStatus.screenRecordingGranted {
                statusMessage = "Ready (mic only — grant Screen Recording for system audio)"
            } else {
                statusMessage = "Ready"
            }
        }
    }

    func requestMicrophonePermission() {
        MemoisDebugLog.shared.write("requestMicrophonePermission: Enable clicked")
        Task {
            let granted = await permissions.requestMicrophoneAccess()
            MemoisDebugLog.shared.write("requestMicrophonePermission: granted=\(granted) status=\(permissions.microphoneAuthStatus)")
            refreshPermissions()
            statusMessage = granted ? "Microphone access granted" : "Microphone access denied"
            // If macOS didn't deliver a prompt (cached `.denied` state on
            // recent OSes after a TCC reset), fall back to opening Settings.
            if !granted && !permissionStatus.microphoneGranted {
                MemoisDebugLog.shared.write("requestMicrophonePermission: opening Settings as fallback")
                permissions.openMicrophoneSettings()
            }
        }
    }

    func requestScreenRecordingPermission() {
        permissions.requestScreenRecordingAccess()
        permissions.openScreenRecordingSettings()
        refreshPermissions()
    }

    func openScreenRecordingSettings() { permissions.openScreenRecordingSettings() }
    func openMicrophoneSettings() { permissions.openMicrophoneSettings() }

    // MARK: - Recording

    func toggleRecording() {
        switch sessionState {
        case .idle, .error:
            if settings.confirmMicBeforeRecording {
                enterPreflight()
            } else {
                recordingName = ""
                beginRecording()
            }
        case .preparing:
            cancelPreflight()
        case .recording:
            stopRecording()
        }
    }

    func handleShortcutPressed() {
        MemoisDebugLog.shared.write("record button/shortcut pressed; sessionState=\(sessionState)")
        guard ensureReadyForRecording() else {
            MemoisDebugLog.shared.write("record blocked by ensureReadyForRecording (sessionState=\(sessionState))")
            return
        }
        toggleRecording()
    }

    private func ensureReadyForRecording() -> Bool {
        refreshPermissions()
        if case .error = sessionState {
            showMainWindow?()
            return false
        }
        return true
    }

    // MARK: - Preflight

    func enterPreflight() {
        MemoisDebugLog.shared.write("enterPreflight requested; sessionState=\(sessionState)")
        switch sessionState {
        case .idle, .error: break
        default:
            MemoisDebugLog.shared.write("enterPreflight aborted: state not idle/error")
            return
        }
        sessionState = .preparing
        statusMessage = "Ready to record"
        recordingName = ""
        micLevel = 0
        systemLevel = 0
        showFloatingPanel?()

        Task {
            do {
                try await audioRecorder.startPreview(deviceUID: settings.selectedMicrophoneUID)
            } catch {
                fail(with: error.localizedDescription)
            }
        }
    }

    func cancelPreflight() {
        guard sessionState == .preparing else { return }
        sessionState = .idle
        statusMessage = "Ready"
        Task { await audioRecorder.stopPreview() }
        hideFloatingPanel?()
    }

    func confirmAndStartRecording() {
        guard sessionState == .preparing else { return }
        Task {
            await audioRecorder.stopPreview()
            beginRecording()
        }
    }

    func changePreflightMic(uid: String?) {
        settings.selectedMicrophoneUID = uid
        guard sessionState == .preparing else { return }
        audioRecorder.switchPreviewDevice(uid: uid)
    }

    private func beginRecording() {
        MemoisDebugLog.shared.write("beginRecording")
        sessionState = .recording
        statusMessage = "Recording..."
        recordingStartedAt = Date()
        recordingDuration = 0
        currentScreenshots = []
        screenshotCount = 0
        showFloatingPanel?()

        if settings.soundEffectsEnabled {
            soundPlayer.play(.recordingStarted, soundName: settings.startRecordingSound)
        }

        // Start duration timer
        durationTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, let start = self.recordingStartedAt else { return }
                self.recordingDuration = Date().timeIntervalSince(start)
            }
        }

        Task {
            do {
                audioStartedAt = Date()
                _ = try await audioRecorder.start(deviceUID: settings.selectedMicrophoneUID)
                await finishingLive?.value
                guard sessionState == .recording else { return }
                liveTranscription.reset()
                liveNotes.reset()
                updateLiveTranscription()
            } catch {
                fail(with: error.localizedDescription)
            }
        }
    }

    // MARK: - Live subtitles and notes

    func toggleLiveSubtitles() {
        settings.liveSubtitlesEnabled.toggle()
        updateLiveTranscription()
    }

    func toggleLiveNotes() {
        settings.liveNotesEnabled.toggle()
        updateLiveTranscription()
    }

    /// Applies the current settings to the recording in progress, if any.
    private func updateLiveTranscription() {
        guard sessionState == .recording, !settings.assemblyAIKey.isEmpty else { return }
        let notes = settings.liveNotesEnabled
        if !notes && !settings.liveSubtitlesEnabled {
            liveTranscription.stop()
        } else if !liveTranscription.isRunning || liveTranscription.hasSpeakers != notes {
            liveTranscription.start(apiKey: settings.assemblyAIKey, withSpeakers: notes, recordingStartedAt: audioStartedAt)
        }
        if notes {
            liveNotes.start(apiKey: settings.assemblyAIKey, meetingDate: audioStartedAt,
                            folder: audioRecorder.recordingFolder, live: liveTranscription)
        } else {
            liveNotes.stop()
        }
    }

    /// Keeps the live text as the recording's transcript, in the same files a batch
    /// transcription writes, so search, speakers and agents just work.
    private func attachLiveTranscript(_ utterances: [TranscriptUtterance], names: [String: String], to recordingID: UUID) {
        guard let index = recordings.firstIndex(where: { $0.id == recordingID }) else { return }
        let recording = recordings[index]
        let text = utterances.map { "Speaker \($0.speaker): \($0.text)" }.joined(separator: "\n\n")
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        do {
            try text.write(to: recording.folderURL.appendingPathComponent("transcript.txt"), atomically: true, encoding: .utf8)
            try encoder.encode(utterances).write(to: recording.utterancesURL, options: .atomic)
        } catch {
            statusMessage = "Could not save the live transcript: \(error.localizedDescription)"
            return
        }
        saveSpeakerNames(names, for: recording)
        recordings[index].transcriptionStatus = .completed
        recordings[index].transcriptionModel = LiveTranscriptionService.modelID
        recordings[index].transcriptionFileName = "transcript.txt"
        recordings[index].speakerCount = Set(utterances.map(\.speaker)).count
        transcriptCache[recordingID] = text
        recordingStore.save(recordings)
    }

    /// Writes the notes of a recording that already has a transcript.
    func writeNotes(for recordingID: UUID) {
        guard let recording = recordings.first(where: { $0.id == recordingID }) else { return }
        guard let data = try? Data(contentsOf: recording.utterancesURL),
              let utterances = try? JSONDecoder().decode([TranscriptUtterance].self, from: data), !utterances.isEmpty else {
            statusMessage = "Notes need a transcript with speakers"
            return
        }
        Task { await writeNotes(utterances, names: loadSpeakerNames(for: recording), previous: nil, for: recording) }
    }

    private func writeNotes(_ utterances: [TranscriptUtterance], names: [String: String], previous: MeetingNotes?, for recording: Recording) async {
        guard !settings.assemblyAIKey.isEmpty else {
            statusMessage = "Add your AssemblyAI API key first"
            return
        }
        guard writingNotes.insert(recording.id).inserted else { return }
        defer { writingNotes.remove(recording.id) }
        statusMessage = "Writing notes..."
        do {
            let result = try await MeetingNotesClient().notes(
                for: utterances, names: names, meetingDate: recording.createdAt,
                previous: previous, isFinal: true, apiKey: settings.assemblyAIKey
            )
            try result.notes.save(in: recording.folderURL)
            statusMessage = "Notes ready"
        } catch {
            statusMessage = "Notes failed: \(error.localizedDescription)"
        }
    }

    private static func postCaptureNotification(_ message: String) {
        let center = UNUserNotificationCenter.current()
        center.requestAuthorization(options: [.alert, .sound]) { granted, _ in
            guard granted else { return }
            let content = UNMutableNotificationContent()
            content.title = "Recording problem"
            content.body = message
            content.sound = .default
            center.add(UNNotificationRequest(identifier: UUID().uuidString, content: content, trigger: nil))
        }
    }

    private func stopRecording() {
        guard sessionState == .recording else { return }
        captureWarning = nil

        durationTimer?.invalidate()
        durationTimer = nil

        let duration = recordingDuration
        sessionState = .idle
        statusMessage = "Saving recording..."
        isSavingRecording = true

        if settings.soundEffectsEnabled {
            soundPlayer.play(.recordingStopped, soundName: settings.stopRecordingSound)
        }

        liveNotes.stop()
        let live = liveTranscription
        let lastWords = Task { await live.finish() }

        finishingLive = Task {
            guard let url = await audioRecorder.stop() else {
                statusMessage = "Recording failed"
                isSavingRecording = false
                return
            }

            let recording = Recording(
                id: UUID(),
                createdAt: Date(),
                durationSeconds: duration,
                audioFileName: url.lastPathComponent,
                folderName: url.deletingLastPathComponent().lastPathComponent,
                name: recordingName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : recordingName.trimmingCharacters(in: .whitespacesAndNewlines),
                transcriptionFileName: nil,
                transcriptionStatus: .none,
                transcriptionModel: nil,
                speakerCount: nil
            )

            recordings.insert(recording, at: 0)
            recordingStore.save(recordings)
            isSavingRecording = false
            statusMessage = "Recording saved"
            micLevel = 0
            systemLevel = 0
            hideFloatingPanel?()

            await lastWords.value
            let utterances = live.utterances, names = live.speakerNames
            guard live.hasSpeakers, !utterances.isEmpty else { return }
            if live.hasGaps {
                // The notes written so far stay, but the text is not the whole meeting.
                statusMessage = "Live transcript incomplete: press Transcribe for the full text"
            } else {
                attachLiveTranscript(utterances, names: names, to: recording.id)
                let previous = MeetingNotes.load(from: recording.folderURL)
                Task { await writeNotes(utterances, names: names, previous: previous, for: recording) }
            }
        }
    }

    // MARK: - Transcription

    func transcribe(recordingID: UUID) {
        guard let index = recordings.firstIndex(where: { $0.id == recordingID }) else { return }
        let recording = recordings[index]

        guard !settings.assemblyAIKey.isEmpty else {
            statusMessage = "Add your AssemblyAI API key first"
            return
        }

        recordings[index].transcriptionStatus = .uploading
        activeTranscription = .uploading
        recordingStore.save(recordings)

        Task {
            do {
                // Upload
                statusMessage = "Uploading audio..."
                let uploadURL = try await assemblyAI.upload(
                    fileURL: recording.audioURL,
                    apiKey: settings.assemblyAIKey
                )

                // Submit transcription
                guard let index = recordings.firstIndex(where: { $0.id == recordingID }) else { return }
                if recordings[index].transcriptionModel == LiveTranscriptionService.modelID {
                    // The live names belong to other speaker letters.
                    saveSpeakerNames([:], for: recording)
                }
                recordings[index].transcriptionStatus = .processing
                recordings[index].transcriptionModel = settings.transcriptionModel
                activeTranscription = .processing
                recordingStore.save(recordings)
                statusMessage = "Transcribing..."

                let transcriptID = try await assemblyAI.transcribe(
                    audioURL: uploadURL,
                    apiKey: settings.assemblyAIKey,
                    model: settings.transcriptionModel,
                    speakerLabels: settings.speakerDiarization
                )

                // Poll for result
                let result = try await assemblyAI.poll(
                    transcriptID: transcriptID,
                    apiKey: settings.assemblyAIKey
                )

                // Save transcript text file in recording's folder
                let formatted = assemblyAI.formatTranscript(result)
                let txtFileName = "transcript.txt"
                let txtURL = recording.folderURL.appendingPathComponent(txtFileName)
                try formatted.write(to: txtURL, atomically: true, encoding: .utf8)

                // Save structured utterance data with timestamps
                if let utterances = result.utterances, !utterances.isEmpty {
                    let transcriptUtterances = utterances.map { u in
                        TranscriptUtterance(
                            id: UUID(),
                            speaker: u.speaker,
                            text: u.text,
                            startMs: u.start,
                            endMs: u.end
                        )
                    }
                    let encoder = JSONEncoder()
                    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
                    if let data = try? encoder.encode(transcriptUtterances) {
                        try? data.write(to: recording.utterancesURL, options: .atomic)
                    }
                }

                // Update recording. AssemblyAI can fall back to another model for
                // languages the requested one doesn't cover, so trust what it reports.
                let modelUsed = result.speech_model_used ?? settings.transcriptionModel
                guard let index = recordings.firstIndex(where: { $0.id == recordingID }) else { return }
                recordings[index].transcriptionStatus = .completed
                recordings[index].transcriptionModel = modelUsed
                recordings[index].transcriptionFileName = txtFileName
                recordings[index].speakerCount = result.utterances?.map(\.speaker).uniqued().count
                transcriptCache[recordingID] = formatted
                activeTranscription = .completed
                recordingStore.save(recordings)
                statusMessage = "Transcription complete"
                if MeetingNotes.load(from: recording.folderURL) != nil {
                    // They came from the live text: write them again from the full one.
                    writeNotes(for: recordingID)
                }

                // Track usage stats
                transcriptionStats.recordTranscription(
                    durationSeconds: recording.durationSeconds,
                    model: modelUsed
                )

            } catch {
                guard let index = recordings.firstIndex(where: { $0.id == recordingID }) else { return }
                recordings[index].transcriptionStatus = .failed
                recordings[index].transcriptionError = error.localizedDescription
                activeTranscription = .failed(error.localizedDescription)
                recordingStore.save(recordings)
                statusMessage = "Transcription failed: \(error.localizedDescription)"
            }
        }
    }

    func importAudio(from sourceURL: URL) {
        let dateFormatter = DateFormatter()
        dateFormatter.dateFormat = "yyyy-MM-dd_HH-mm-ss"
        let folderName = dateFormatter.string(from: Date())
        let folderURL = Recording.recordingsDirectory.appendingPathComponent(folderName, isDirectory: true)
        try? FileManager.default.createDirectory(at: folderURL, withIntermediateDirectories: true)

        let destFileName = "recording.\(sourceURL.pathExtension.lowercased())"
        let destURL = folderURL.appendingPathComponent(destFileName)

        do {
            try FileManager.default.copyItem(at: sourceURL, to: destURL)

            // Get audio duration
            let asset = AVURLAsset(url: destURL)
            let duration = Double(CMTimeGetSeconds(asset.duration))

            let recording = Recording(
                id: UUID(),
                createdAt: Date(),
                durationSeconds: duration > 0 ? duration : 0,
                audioFileName: destFileName,
                folderName: folderName,
                name: sourceURL.deletingPathExtension().lastPathComponent,
                transcriptionFileName: nil,
                transcriptionStatus: .none,
                transcriptionModel: nil,
                speakerCount: nil
            )

            recordings.insert(recording, at: 0)
            recordingStore.save(recordings)
            statusMessage = "Audio imported"
        } catch {
            statusMessage = "Import failed: \(error.localizedDescription)"
        }
    }

    func deleteRecording(id: UUID) {
        guard let index = recordings.firstIndex(where: { $0.id == id }) else { return }
        let recording = recordings[index]

        // Delete entire recording folder (or individual files for legacy recordings)
        if recording.folderName != nil {
            try? FileManager.default.removeItem(at: recording.folderURL)
        } else {
            try? FileManager.default.removeItem(at: recording.audioURL)
            if let txtURL = recording.transcriptionURL {
                try? FileManager.default.removeItem(at: txtURL)
            }
        }

        recordings.remove(at: index)
        transcriptCache.removeValue(forKey: id)
        recordingStore.save(recordings)
    }

    /// Recordings whose prebuilt search haystack contains the query. Cheap: no disk, no date
    /// formatting, no locale-aware comparison — just a substring scan over precomputed strings.
    func recordingsMatching(_ query: String) -> [Recording] {
        let needle = query.lowercased()
        if needle.isEmpty { return recordings }
        return recordings.filter { searchIndex[$0.id]?.range(of: needle) != nil }
    }

    /// Snapshot of the data needed to build one recording's search haystack, off the main thread.
    private struct SearchSource: Sendable {
        let id: UUID
        let createdAt: Date
        let status: String
        let folder: String
        let name: String
        let durationSeconds: Double
        let transcriptURL: URL?
    }

    private func searchSources() -> [SearchSource] {
        recordings.map { rec in
            SearchSource(
                id: rec.id,
                createdAt: rec.createdAt,
                status: rec.transcriptionStatus.rawValue,
                folder: rec.folderName ?? "",
                name: rec.name ?? "",
                durationSeconds: rec.durationSeconds,
                transcriptURL: rec.transcriptionURL
            )
        }
    }

    /// Builds the lowercased haystack for one recording. `nonisolated` so it can run off the main actor.
    private nonisolated static func searchHaystack(for source: SearchSource, transcript: String?) -> String {
        let dateStr = source.createdAt.formatted(date: .abbreviated, time: .shortened)
        let dur = String(format: "%d:%02d", Int(source.durationSeconds) / 60, Int(source.durationSeconds) % 60)
        var parts = [dateStr, source.status, source.folder, source.name, dur]
        if let transcript, !transcript.isEmpty { parts.append(transcript) }
        return parts.joined(separator: "\n").lowercased()
    }

    /// One-time launch warm-up: read every transcript from disk and build the search index, all off the main thread.
    private func preloadSearchData() {
        let sources = searchSources()
        Task.detached(priority: .utility) { [weak self] in
            var transcripts: [UUID: String] = [:]
            var index: [UUID: String] = [:]
            for source in sources {
                let transcript = source.transcriptURL.flatMap { try? String(contentsOf: $0, encoding: .utf8) }
                if let transcript { transcripts[source.id] = transcript }
                index[source.id] = AppModel.searchHaystack(for: source, transcript: transcript)
            }
            await MainActor.run {
                self?.transcriptCache = transcripts
                self?.searchIndex = index
            }
        }
    }

    /// Rebuild the search index from current recordings + the in-memory transcript cache (no disk), off the main thread.
    private func rebuildSearchIndex() {
        let cache = transcriptCache
        let sources = searchSources()
        Task.detached(priority: .utility) { [weak self] in
            var index: [UUID: String] = [:]
            for source in sources {
                index[source.id] = AppModel.searchHaystack(for: source, transcript: cache[source.id])
            }
            await MainActor.run { self?.searchIndex = index }
        }
    }

    func readTranscript(for recording: Recording) -> String? {
        guard let url = recording.transcriptionURL else { return nil }
        return try? String(contentsOf: url, encoding: .utf8)
    }

    func loadSpeakerNames(for recording: Recording) -> [String: String] {
        let url = recording.speakerNamesURL
        guard let data = try? Data(contentsOf: url),
              let names = try? JSONDecoder().decode([String: String].self, from: data) else {
            return [:]
        }
        return names
    }

    func saveSpeakerNames(_ names: [String: String], for recording: Recording) {
        let url = recording.speakerNamesURL
        guard let data = try? JSONEncoder().encode(names) else { return }
        try? data.write(to: url, options: .atomic)
    }

    func saveHeadlessCodingResponse(
        _ response: String,
        projectName: String,
        for recordingId: UUID,
        agent: HeadlessCodingAgent
    ) {
        guard let index = recordings.firstIndex(where: { $0.id == recordingId }) else { return }
        try? response.write(to: recordings[index].responseURL(for: agent), atomically: true, encoding: .utf8)

        switch agent {
        case .claudeCode:
            recordings[index].claudeCodeSentAt = Date()
            recordings[index].claudeCodeProject = projectName
        case .codex:
            recordings[index].codexSentAt = Date()
            recordings[index].codexProject = projectName
        }

        // Sending to an AI agent counts as processing the recording.
        if recordings[index].manuallyProcessedAt == nil {
            recordings[index].manuallyProcessedAt = Date()
        }

        recordingStore.save(recordings)
    }

    func loadHeadlessCodingResponse(for recording: Recording, agent: HeadlessCodingAgent) -> String? {
        try? String(contentsOf: recording.responseURL(for: agent), encoding: .utf8)
    }

    func saveClaudeCodeResponse(_ response: String, projectName: String, for recordingId: UUID) {
        saveHeadlessCodingResponse(response, projectName: projectName, for: recordingId, agent: .claudeCode)
    }

    func loadClaudeCodeResponse(for recording: Recording) -> String? {
        loadHeadlessCodingResponse(for: recording, agent: .claudeCode)
    }

    func saveCodexResponse(_ response: String, projectName: String, for recordingId: UUID) {
        saveHeadlessCodingResponse(response, projectName: projectName, for: recordingId, agent: .codex)
    }

    func loadCodexResponse(for recording: Recording) -> String? {
        loadHeadlessCodingResponse(for: recording, agent: .codex)
    }

    func applyingSpeakerNames(_ names: [String: String], to transcript: String) -> String {
        var result = transcript
        for (key, name) in names where !name.isEmpty {
            result = result.replacingOccurrences(of: "Speaker \(key):", with: "\(name):")
        }
        return result
    }

    /// Builds the full copyable text: title + transcript (with speaker names) + screenshot references
    func buildCopyText(for recording: Recording) -> String? {
        let rawTranscript = readTranscript(for: recording)
        let speakerNames = loadSpeakerNames(for: recording)
        let screenshots = loadScreenshots(for: recording)

        let hasTranscript = rawTranscript != nil && !rawTranscript!.isEmpty
        let hasScreenshots = !screenshots.isEmpty

        guard hasTranscript || hasScreenshots else { return nil }

        var parts: [String] = []

        // Title at the top
        if let name = recording.name, !name.isEmpty {
            parts.append("# \(name)")
            parts.append("")
        }

        // Transcript body with speaker names applied
        if let raw = rawTranscript, !raw.isEmpty {
            parts.append(applyingSpeakerNames(speakerNames, to: raw))
        }

        // Screenshot references at the end
        if hasScreenshots {
            parts.append("")
            parts.append("---")
            parts.append("Screenshots:")
            for screenshot in screenshots {
                let url = recording.screenshotURL(for: screenshot)
                parts.append("[\(screenshot.formattedTimestamp)] \(url.path)")
            }
        }

        return parts.joined(separator: "\n")
    }

    func buildHeadlessCodingPrompt(
        for recording: Recording,
        project: HeadlessCodingProject? = nil,
        extraInstructions: String? = nil
    ) -> String {
        let speakerNames = loadSpeakerNames(for: recording)
        let rawTranscript = readTranscript(for: recording) ?? ""
        let transcript = applyingSpeakerNames(speakerNames, to: rawTranscript)

        let dateFormatter = DateFormatter()
        dateFormatter.dateStyle = .long
        dateFormatter.timeStyle = .short
        let dateStr = dateFormatter.string(from: recording.createdAt)

        let recordingName = recording.name ?? "Untitled Recording"
        let speakerList = speakerNames.values.filter { !$0.isEmpty }.joined(separator: ", ")
        let template = project?.customPrompt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let extras = extraInstructions?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""

        if !template.isEmpty {
            return renderHeadlessCodingPromptTemplate(
                template,
                recordingName: recordingName,
                transcriptDate: dateStr,
                transcript: transcript,
                extraInstructions: extras
            )
        }

        var prompt = "Here is the transcript from a meeting recorded on \(dateStr), titled '\(recordingName)'.\n\n"
        if !speakerList.isEmpty {
            prompt += "Speakers: \(speakerList)\n\n"
        }
        if !extras.isEmpty {
            prompt += "Additional context from the user:\n\(extras)\n\n"
        }
        prompt += transcript

        return prompt
    }

    private func renderHeadlessCodingPromptTemplate(
        _ template: String,
        recordingName: String,
        transcriptDate: String,
        transcript: String,
        extraInstructions: String = ""
    ) -> String {
        let replacements = [
            "{{meetingName}}": recordingName,
            "{{recordingName}}": recordingName,
            "{{transcriptDate}}": transcriptDate,
            "{{meetingDate}}": transcriptDate,
        ]

        var rendered = template
        for (placeholder, value) in replacements {
            rendered = rendered.replacingOccurrences(of: placeholder, with: value)
        }
        rendered = rendered.replacingOccurrences(of: "{{speakers}}", with: "")
        rendered = rendered.replacingOccurrences(of: "{{transcript}}", with: "")

        let trimmed = rendered.trimmingCharacters(in: .whitespacesAndNewlines)
        let extrasBlock = extraInstructions.isEmpty
            ? ""
            : "Additional context from the user:\n\(extraInstructions)\n\n"

        guard !trimmed.isEmpty else {
            return extrasBlock + transcript
        }

        if transcript.isEmpty {
            return trimmed + (extrasBlock.isEmpty ? "" : "\n\n\(extrasBlock.trimmingCharacters(in: .whitespacesAndNewlines))")
        }

        return "\(trimmed)\n\n\(extrasBlock)Transcript:\n\(transcript)"
    }

    func renameRecording(id: UUID, name: String) {
        guard let index = recordings.firstIndex(where: { $0.id == id }) else { return }
        recordings[index].name = name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : name.trimmingCharacters(in: .whitespacesAndNewlines)
        recordingStore.save(recordings)
    }

    func toggleManuallyProcessed(recordingID: UUID) {
        guard let index = recordings.firstIndex(where: { $0.id == recordingID }) else { return }
        recordings[index].manuallyProcessedAt = recordings[index].manuallyProcessedAt == nil ? Date() : nil
        recordingStore.save(recordings)
    }

    // MARK: - Repair

    func repairRecording(id: UUID) {
        guard let index = recordings.firstIndex(where: { $0.id == id }) else { return }
        guard !repairingRecordingIDs.contains(id) else { return }
        let recording = recordings[index]
        let chunks = recording.chunkURLs
        guard !chunks.isEmpty else {
            statusMessage = "No chunks found to repair"
            return
        }

        repairingRecordingIDs.insert(id)
        statusMessage = "Repairing recording..."

        Task {
            let finalURL = recording.folderURL.appendingPathComponent("recording.m4a")

            let composition = AVMutableComposition()
            guard let sysTrackComp = composition.addMutableTrack(
                withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid
            ),
            let micTrackComp = composition.addMutableTrack(
                withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid
            ) else {
                repairingRecordingIDs.remove(id)
                statusMessage = "Repair failed: could not create composition"
                return
            }

            var currentTime = CMTime.zero
            for chunkURL in chunks {
                let asset = AVURLAsset(url: chunkURL)
                do {
                    let tracks = try await asset.loadTracks(withMediaType: .audio)
                    let duration = try await asset.load(.duration)
                    let range = CMTimeRange(start: .zero, duration: duration)
                    if let sys = tracks.first {
                        try sysTrackComp.insertTimeRange(range, of: sys, at: currentTime)
                    }
                    if tracks.count > 1 {
                        try micTrackComp.insertTimeRange(range, of: tracks[1], at: currentTime)
                    }
                    currentTime = CMTimeAdd(currentTime, duration)
                } catch {
                    continue
                }
            }

            guard let exportSession = AVAssetExportSession(
                asset: composition, presetName: AVAssetExportPresetAppleM4A
            ) else {
                repairingRecordingIDs.remove(id)
                statusMessage = "Repair failed: export not available"
                return
            }

            exportSession.outputURL = finalURL
            exportSession.outputFileType = .m4a
            await exportSession.export()

            guard exportSession.status == .completed else {
                repairingRecordingIDs.remove(id)
                statusMessage = "Repair failed: \(exportSession.error?.localizedDescription ?? "export error")"
                return
            }

            // Clean up chunks
            for url in chunks {
                try? FileManager.default.removeItem(at: url)
            }

            // Update recording metadata
            guard let index = recordings.firstIndex(where: { $0.id == id }) else { return }
            recordings[index] = Recording(
                id: recording.id,
                createdAt: recording.createdAt,
                durationSeconds: CMTimeGetSeconds(currentTime),
                audioFileName: "recording.m4a",
                folderName: recording.folderName,
                name: recording.name,
                transcriptionFileName: recording.transcriptionFileName,
                transcriptionStatus: recording.transcriptionStatus == .failed ? .none : recording.transcriptionStatus,
                transcriptionModel: recording.transcriptionModel,
                speakerCount: recording.speakerCount
            )
            recordingStore.save(recordings)
            repairingRecordingIDs.remove(id)
            statusMessage = "Recording repaired"
        }
    }

    // MARK: - Screenshots

    func captureScreenshot() {
        guard sessionState == .recording else { return }
        guard let screen = NSScreen.main else { return }

        let timestamp = recordingDuration

        let window = ScreenshotSelectionWindow(screen: screen)
        window.onCapture = { [weak self] image in
            guard let self else { return }
            Task { @MainActor in
                self.saveScreenshot(image, at: timestamp)
                self.screenshotWindow = nil
            }
        }
        screenshotWindow = window
        window.makeKeyAndOrderFront(nil)
    }

    private func saveScreenshot(_ image: NSImage, at timestamp: TimeInterval) {
        guard let folderName = audioRecorder.recordingFolderName else { return }
        let folderURL = Recording.recordingsDirectory.appendingPathComponent(folderName, isDirectory: true)

        let index = currentScreenshots.count
        let minutes = Int(timestamp) / 60
        let seconds = Int(timestamp) % 60
        let filename = String(format: "screenshot_%02d_%dm%02ds.png", index, minutes, seconds)

        guard let tiffData = image.tiffRepresentation,
              let bitmap = NSBitmapImageRep(data: tiffData),
              let pngData = bitmap.representation(using: .png, properties: [:]) else { return }

        let fileURL = folderURL.appendingPathComponent(filename)
        try? pngData.write(to: fileURL, options: .atomic)

        let screenshot = Screenshot(id: UUID(), filename: filename, timestamp: timestamp)
        currentScreenshots.append(screenshot)
        screenshotCount = currentScreenshots.count

        // Persist screenshots metadata
        saveScreenshots(currentScreenshots, to: folderURL)
    }

    private func saveScreenshots(_ screenshots: [Screenshot], to folderURL: URL) {
        let url = folderURL.appendingPathComponent("screenshots.json")
        guard let data = try? JSONEncoder().encode(screenshots) else { return }
        try? data.write(to: url, options: .atomic)
    }

    func loadUtterances(for recording: Recording) -> [TranscriptUtterance] {
        let url = recording.utterancesURL
        guard let data = try? Data(contentsOf: url),
              let utterances = try? JSONDecoder().decode([TranscriptUtterance].self, from: data) else {
            return []
        }
        return utterances
    }

    func loadScreenshots(for recording: Recording) -> [Screenshot] {
        let url = recording.screenshotsURL
        guard let data = try? Data(contentsOf: url),
              let screenshots = try? JSONDecoder().decode([Screenshot].self, from: data) else {
            return []
        }
        return screenshots.sorted { $0.timestamp < $1.timestamp }
    }

    func showInFinder(recording: Recording) {
        let fileURL = recording.transcriptionURL ?? recording.audioURL
        NSWorkspace.shared.selectFile(fileURL.path, inFileViewerRootedAtPath: fileURL.deletingLastPathComponent().path)
    }

    private func fail(with message: String) {
        MemoisDebugLog.shared.write("fail: \(message)")
        micLevel = 0
        systemLevel = 0
        durationTimer?.invalidate()
        durationTimer = nil
        sessionState = .error(message)
        statusMessage = message
        hideFloatingPanel?()
    }
}

// Helper
extension Sequence where Element: Hashable {
    func uniqued() -> [Element] {
        var seen = Set<Element>()
        return filter { seen.insert($0).inserted }
    }
}
