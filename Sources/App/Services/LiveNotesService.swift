import Foundation

/// Rewrites the notes about once a minute while the meeting is being recorded.
@MainActor
final class LiveNotesService: ObservableObject {
    @Published private(set) var notes: MeetingNotes?
    @Published private(set) var isUpdating = false
    @Published private(set) var problem: String?
    @Published private(set) var costUSD = 0.0

    private var loop: Task<Void, Never>?
    nonisolated static let interval: TimeInterval = 60
    /// Measured on a one-hour meeting.
    static let typicalPricePerHourUSD = 0.12
    /// Below this there is nothing worth summarising.
    private static let minimumWords = 40

    func reset() {
        stop()
        notes = nil
        problem = nil
        costUSD = 0
    }

    func stop() {
        loop?.cancel()
        loop = nil
        isUpdating = false
    }

    /// The whole transcript goes every time, so a decision that changes later is corrected.
    /// ponytail: cost grows with the square of the length (roughly $0.12 for 1 h, $0.75 for 3 h); send only the new part if that ever matters.
    func start(apiKey: String, meetingDate: Date, folder: URL?, live: LiveTranscriptionService,
               client: MeetingNotesClient = .init(), interval: TimeInterval = LiveNotesService.interval) {
        stop()
        loop = Task { [weak self, weak live] in
            var lastCount = 0
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: UInt64(interval * 1_000_000_000))
                guard !Task.isCancelled, let self, let live else { return }
                let utterances = live.utterances
                let words = utterances.reduce(0) { $0 + $1.text.split(separator: " ").count }
                guard utterances.count != lastCount, words >= Self.minimumWords else { continue }
                self.isUpdating = true
                do {
                    let result = try await client.notes(for: utterances, names: live.speakerNames, meetingDate: meetingDate,
                                                        previous: self.notes, isFinal: false, apiKey: apiKey)
                    guard !Task.isCancelled else { return }
                    lastCount = utterances.count
                    self.notes = result.notes
                    self.costUSD += result.costUSD
                    self.problem = nil
                    if let folder { try? result.notes.save(in: folder) }
                } catch {
                    guard !Task.isCancelled else { return }
                    self.problem = error.localizedDescription + ". Trying again in a minute."
                }
                self.isUpdating = false
            }
        }
    }
}

extension MeetingNotes {
    static let fileName = "notes.json"

    func save(in folder: URL) throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        encoder.dateEncodingStrategy = .iso8601
        try encoder.encode(self).write(to: folder.appendingPathComponent(Self.fileName), options: .atomic)
    }

    static func load(from folder: URL) -> MeetingNotes? {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return (try? Data(contentsOf: folder.appendingPathComponent(fileName))).flatMap { try? decoder.decode(MeetingNotes.self, from: $0) }
    }
}
