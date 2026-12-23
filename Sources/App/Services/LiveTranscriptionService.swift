import AVFoundation
import Foundation

/// High-level orchestrator for live transcription (subtitles and live notes).
///
/// Owns one audio pipeline + WebSocket per source, exposes Combine-friendly
/// state for SwiftUI consumption, and reconnects while the recording goes on.
@MainActor
final class LiveTranscriptionService: ObservableObject {
    enum Status: Equatable {
        case idle
        case connecting
        case live
        case error(String)
        case stopped
    }

    struct Turn: Identifiable, Equatable {
        let id: String
        /// Session and turn order: a later version of the same turn replaces it.
        let key: String
        let text: String
        let language: String?
        /// Same letters a batch transcript uses. Nil when speakers are not told apart.
        let speaker: String?
        let startMs: Int
        let endMs: Int
        var words: [EchoFilter.Word] = []
    }

    nonisolated static let modelID = "assemblyai-stt-3-7-realtime"
    /// USD per hour, from AssemblyAI's pricing page. Telling speakers apart is an add-on.
    nonisolated static let pricePerHourUSD = 0.30, speakersPricePerHourUSD = 0.12

    /// Without the echo of the speakers in the microphone.
    @Published private(set) var committedTurns: [Turn] = []
    @Published private(set) var partial: String = ""
    @Published private(set) var status: Status = .idle
    @Published private(set) var detectedLanguage: String?
    @Published private(set) var bytesSent: Int = 0
    @Published private(set) var peakLevel: Float = 0
    @Published private(set) var lastEventType: String?
    @Published private(set) var audioFormatInfo: String?
    /// Speaker letter → name, for the ones we know: the microphone is "Me".
    @Published private(set) var speakerNames: [String: String] = [:]
    @Published private(set) var costUSD = 0.0

    /// True while microphone and system audio are both being transcribed, speakers told apart.
    private(set) var hasSpeakers = false
    /// True if some of the recording was not transcribed live, so the text cannot replace a full transcript.
    private(set) var hasGaps = false

    private nonisolated let microphone = LiveChannel()
    private nonisolated let system = LiveChannel()
    private var tasks: [Task<Void, Never>] = []
    private var isFinishing = false
    private var sessionCount = 0
    private var liveChannels: Set<ObjectIdentifier> = []
    private var partials: [ObjectIdentifier: String] = [:]
    /// Everything received, echo included: the two copies arrive in any order.
    private var receivedTurns: [Turn] = []
    private var letters: [String: String] = [:]

    init() {
        system.pipeline.onDiagnostics = { [weak self] total, peak in
            Task { @MainActor [weak self] in
                self?.bytesSent = total
                self?.peakLevel = peak
            }
        }
        system.pipeline.onFormatInfo = { [weak self] info in
            Task { @MainActor [weak self] in
                self?.audioFormatInfo = info
            }
        }
    }

    var isRunning: Bool { !tasks.isEmpty }

    /// Forgets the previous recording.
    func reset() {
        stop()
        committedTurns = []
        receivedTurns = []
        system.forgetLevels()
        detectedLanguage = nil
        speakerNames = [:]
        letters = [:]
        hasGaps = false
        costUSD = 0
        bytesSent = 0
        status = .idle
    }

    /// - Parameter withSpeakers: also transcribes the microphone and tells the other speakers apart.
    ///   Off, only the system audio is sent, which is all subtitles need.
    func start(apiKey: String, withSpeakers: Bool = false, recordingStartedAt: Date = Date()) {
        let trimmed = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            status = .error("Missing AssemblyAI key")
            return
        }
        if !tasks.isEmpty || !committedTurns.isEmpty || Date().timeIntervalSince(recordingStartedAt) > 10 { hasGaps = true }
        stop()
        hasSpeakers = withSpeakers
        status = .connecting
        for channel in withSpeakers ? [microphone, system] : [system] {
            channel.pipeline.reset()
            tasks.append(Task { [weak self] in
                await self?.run(channel, apiKey: trimmed, recordingStartedAt: recordingStartedAt)
            })
        }
    }

    // Straight from the capture threads: a busy main thread must not hold or reorder the audio.
    nonisolated func ingestMic(_ buffer: AVAudioPCMBuffer) {
        microphone.pipeline.ingestMic(buffer)
    }

    nonisolated func ingestSystem(_ sampleBuffer: CMSampleBuffer) {
        system.pipeline.ingestSystem(sampleBuffer)
    }

    func stop() {
        tasks.forEach { $0.cancel() }
        tasks = []
        close(microphone)
        close(system)
        liveChannels = []
        partials = [:]
        partial = ""
        if case .error = status { return }
        status = .stopped
    }

    /// Stops, but first waits a few seconds for the last words to arrive.
    func finish() async {
        guard !tasks.isEmpty else { hasGaps = true; return }
        isFinishing = true
        defer { isFinishing = false }
        microphone.askToFinish()
        system.askToFinish()
        let running = tasks
        await withTaskGroup(of: Void.self) { group in
            group.addTask { for task in running { await task.value } }
            group.addTask { try? await Task.sleep(nanoseconds: 5_000_000_000) }
            await group.next()
            stop()
            group.cancelAll()
        }
    }

    /// What has been said so far, in the format a batch transcript is saved in.
    var utterances: [TranscriptUtterance] {
        // While somebody is still talking, what the microphone heard meanwhile may turn out to be an echo.
        let settledMs = partials[ObjectIdentifier(system)] == nil ? Int.max : receivedTurns.last { !isMine($0) }?.endMs ?? 0
        return committedTurns.filter { !isMine($0) || $0.endMs <= settledMs }.map {
            TranscriptUtterance(id: UUID(), speaker: $0.speaker ?? "A", text: $0.text, startMs: $0.startMs, endMs: $0.endMs)
        }
    }

    /// Cost of the sessions that are still open; closed ones are in `costUSD`.
    var runningCostUSD: Double { cost(microphone.seconds, microphone) + cost(system.seconds, system) }

    // MARK: - Private

    private func cost(_ seconds: Double, _ channel: LiveChannel) -> Double {
        seconds / 3600 * (Self.pricePerHourUSD + (hasSpeakers && channel === system ? Self.speakersPricePerHourUSD : 0))
    }

    private func close(_ channel: LiveChannel) {
        costUSD += cost(channel.seconds, channel)
        channel.disconnect()
    }

    /// Keeps one source transcribed until stopped. Connections drop: networks fail and AssemblyAI ends sessions after 3 hours.
    private func run(_ channel: LiveChannel, apiKey: String, recordingStartedAt: Date) async {
        let id = ObjectIdentifier(channel)
        var failures = 0
        while !Task.isCancelled {
            sessionCount += 1
            let session = sessionCount
            let client = RealtimeTranscriptionClient()
            guard let events = try? client.connect(apiKey: apiKey, speakerLabels: hasSpeakers && channel === system) else { return }
            channel.connect(client, recordingStartedAt: recordingStartedAt)

            for await event in events {
                if case .begin = event {
                    failures = 0
                    liveChannels.insert(id)
                    if liveChannels.count == tasks.count { status = .live }
                } else if case .error(let code, let message) = event, code == 1008 {
                    // Bad key or no credit: trying again would not help.
                    if !Task.isCancelled { status = .error(message) }
                }
                if !Task.isCancelled { handle(event, from: channel, session: session) }
            }

            close(channel)
            if Task.isCancelled || isFinishing { return }
            hasGaps = true
            liveChannels.remove(id)
            partials[id] = nil
            if case .error = status { return }
            status = .connecting
            failures += 1
            MemoisDebugLog.shared.write("[live] session \(session) ended, reconnecting (attempt \(failures))")
            try? await Task.sleep(nanoseconds: UInt64(min(30, 1 << min(failures, 5))) * 1_000_000_000)
        }
    }

    private func handle(_ event: LiveTranscriptionMessage, from channel: LiveChannel, session: Int) {
        switch event {
        case .begin: lastEventType = "Begin"
        case .turn: lastEventType = "Turn"
        case .termination: lastEventType = "Termination"
        case .speechStarted: lastEventType = "SpeechStarted"
        case .error: lastEventType = "Error"
        case .warning: lastEventType = "Warning"
        case .unknown: lastEventType = "Unknown"
        }
        guard case .turn(let payload) = event else { return }
        if let lang = payload.languageCode { detectedLanguage = lang }
        partials[ObjectIdentifier(channel)] = payload.endOfTurn || payload.transcript.isEmpty ? nil : payload.transcript
        partial = partials[ObjectIdentifier(system)] ?? partials[ObjectIdentifier(microphone)] ?? ""
        guard payload.endOfTurn else { return }

        let key = "\(session).\(payload.turnOrder)"
        receivedTurns.removeAll { $0.key == key }
        for (part, words) in payload.partsBySpeaker.enumerated() where !words.text.isEmpty {
            let turn = Turn(
                id: "\(key).\(part)", key: key, text: words.text, language: payload.languageCode,
                speaker: hasSpeakers ? letter(for: channel === microphone ? "me" : "\(session).\(words.speaker ?? "?")") : nil,
                startMs: channel.recordingMs(words.startMs), endMs: channel.recordingMs(words.endMs),
                words: words.words.map { .init(text: $0.text, startMs: channel.recordingMs($0.start), endMs: channel.recordingMs($0.end)) }
            )
            let position = receivedTurns.lastIndex { $0.startMs <= turn.startMs }.map { $0 + 1 } ?? 0
            receivedTurns.insert(turn, at: position)
        }
        committedTurns = withoutEcho(receivedTurns)
    }

    private func isMine(_ turn: Turn) -> Bool { turn.speaker != nil && turn.speaker == letters["me"] }

    private func withoutEcho(_ turns: [Turn]) -> [Turn] {
        let others = turns.filter { !isMine($0) }
        return turns.flatMap { turn -> [Turn] in
            guard isMine(turn) else { return [turn] }
            let near = others.filter { $0.endMs >= turn.startMs - 2500 && $0.startMs <= turn.endMs + 2500 }
            guard !near.isEmpty else { return [turn] }
            let kept = EchoFilter.keep(turn.words, system: near.flatMap(\.words), systemIsLoud: system.isLoud)
            if kept == [turn.words] { return [turn] }
            return kept.enumerated().map { index, words in
                Turn(id: "\(turn.id).\(index)", key: turn.key, text: words.map(\.text).joined(separator: " "), language: turn.language,
                     speaker: turn.speaker, startMs: words[0].startMs, endMs: words[words.count - 1].endMs, words: words)
            }
        }
        .sorted { $0.startMs < $1.startMs }
    }

    /// Speakers get A, B, C… in order of appearance. AssemblyAI starts over on every
    /// connection, so after a drop the same person gets a new letter.
    private func letter(for speaker: String) -> String {
        if let known = letters[speaker] { return known }
        let letter = String(UnicodeScalar(UInt8(65 + min(letters.count, 25))))
        letters[speaker] = letter
        if speaker == "me" { speakerNames[letter] = "Me" }
        return letter
    }
}

/// One audio source and its AssemblyAI session.
private final class LiveChannel: @unchecked Sendable {
    let pipeline = LiveAudioPipeline()

    private let lock = NSLock()
    private var client: RealtimeTranscriptionClient?
    private var recordingStartedAt = Date()
    private var sentMs = 0
    /// Session time → recording time. A second entry appears when the source went quiet for a while (device change).
    private var clock: [(sessionMs: Int, recordingMs: Int)] = []
    /// Tenths of a second of the recording in which this source was playing something.
    private var loudTenths: Set<Int> = []

    init() {
        pipeline.onChunk = { [weak self] in self?.send($0) }
    }

    func connect(_ client: RealtimeTranscriptionClient, recordingStartedAt: Date) {
        lock.withLock {
            self.client = client
            self.recordingStartedAt = recordingStartedAt
            sentMs = 0
            clock = []
        }
    }

    func disconnect() {
        let old = lock.withLock {
            defer { client = nil; sentMs = 0 }
            return client
        }
        old?.terminate()
    }

    /// Seconds of audio sent in the current session.
    var seconds: Double { lock.withLock { Double(sentMs) / 1000 } }

    func isLoud(from startMs: Int, to endMs: Int) -> Bool {
        lock.withLock { (startMs / 100...max(startMs, endMs) / 100).contains(where: loudTenths.contains) }
    }

    func forgetLevels() { lock.withLock { loudTenths = [] } }

    func askToFinish() {
        lock.withLock { client }?.requestTermination()
    }

    func recordingMs(_ sessionMs: Int) -> Int {
        lock.withLock {
            guard let mark = clock.last(where: { $0.sessionMs <= sessionMs }) ?? clock.first else { return sessionMs }
            return max(0, mark.recordingMs + sessionMs - mark.sessionMs)
        }
    }

    private func send(_ chunk: Data) {
        let client: RealtimeTranscriptionClient? = lock.withLock {
            guard let client = self.client else { return nil }
            let length = chunk.count / 32 // 16 kHz, 2 bytes per sample
            let now = Int(Date().timeIntervalSince(recordingStartedAt) * 1000) - length
            let expected = clock.last.map { $0.recordingMs + sentMs - $0.sessionMs }
            if expected == nil || now - expected! > 1500 { clock.append((sentMs, now)) }
            let peak = chunk.withUnsafeBytes { $0.bindMemory(to: Int16.self).lazy.map { $0.magnitude }.max() ?? 0 }
            if peak > 330, let mark = clock.last { // -40 dB
                let start = mark.recordingMs + sentMs - mark.sessionMs
                loudTenths.formUnion(start / 100...(start + length) / 100)
            }
            sentMs += length
            return client
        }
        client?.send(chunk)
    }
}

extension LiveTranscriptionMessage.TurnPayload {
    struct Part {
        let speaker: String?
        let text: String
        let startMs: Int
        let endMs: Int
        var words: [LiveTranscriptionMessage.Word] = []
    }

    /// People answer each other faster than turns end, so one turn often carries several speakers.
    var partsBySpeaker: [Part] {
        let words = words ?? []
        guard let first = words.first, let last = words.last else {
            return [Part(speaker: speakerLabel, text: transcript, startMs: 0, endMs: 0)]
        }
        var runs: [(speaker: String?, words: [LiveTranscriptionMessage.Word])] = []
        for word in words {
            let speaker = word.speaker ?? runs.last?.speaker ?? speakerLabel
            if let run = runs.last, run.speaker == speaker {
                runs[runs.count - 1].words.append(word)
            } else {
                runs.append((speaker, [word]))
            }
        }
        guard runs.count > 1 else {
            return [Part(speaker: runs[0].speaker, text: transcript, startMs: first.start, endMs: last.end, words: words)]
        }
        // Some languages do not put spaces between words.
        let separator = words.map(\.text).joined() == transcript ? "" : " "
        return runs.map { run in
            Part(speaker: run.speaker, text: run.words.map(\.text).joined(separator: separator),
                 startMs: run.words[0].start, endMs: run.words[run.words.count - 1].end, words: run.words)
        }
    }
}
