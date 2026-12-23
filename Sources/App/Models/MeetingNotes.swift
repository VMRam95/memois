import Foundation

/// Structured notes of a meeting, saved as `notes.json` next to the recording.
struct MeetingNotes: Codable, Equatable {
    struct Item: Codable, Equatable, Identifiable {
        var text: String
        var owner: String?
        /// ISO day, `yyyy-MM-dd`.
        var due: String?
        /// Words from the transcript that back this item. Nil when they could not be found in it.
        var quote: String?
        /// Where the quote was said, in milliseconds into the recording.
        var atMs: Int?
        /// When the item first showed up, so live notes can point out what is new.
        var firstSeen: Date

        var id: String { "\(text)|\(quote ?? "")" }
        var formattedTime: String? {
            atMs.map { String(format: "%d:%02d", $0 / 60000, $0 / 1000 % 60) }
        }
    }

    var version = 1
    var title: String
    var summary: String
    var keyPoints: [String]
    var decisions: [Item]
    var tasks: [Item]
    var questions: [Item]
    var model: String
    var updatedAt: Date
    /// False while the meeting is still going on.
    var isFinal: Bool

    func markdown(names: [String: String] = [:], withQuotes: Bool = false) -> String {
        func line(_ item: Item, box: Bool) -> String {
            var extra: [String] = []
            if let owner = item.owner { extra.append(owner) }
            if let due = item.due { extra.append(due) }
            if let time = item.formattedTime { extra.append(time) }
            return (box ? "- [ ] " : "- ") + item.text + (extra.isEmpty ? "" : " (\(extra.joined(separator: " · ")))")
                + (withQuotes ? item.quote.map { " [quote: \($0)]" } ?? "" : "")
        }
        var parts = ["# \(title)", summary]
        if !keyPoints.isEmpty { parts.append("## Key points\n" + keyPoints.map { "- \($0)" }.joined(separator: "\n")) }
        for (heading, items, box) in [("Decisions", decisions, false), ("Tasks", tasks, true), ("Open questions", questions, false)] where !items.isEmpty {
            parts.append("## \(heading)\n" + items.map { line($0, box: box) }.joined(separator: "\n"))
        }
        return Self.naming(parts.joined(separator: "\n\n"), names)
    }

    /// Replaces "Speaker B" with the name the user gave to that speaker.
    static func naming(_ text: String, _ names: [String: String]) -> String {
        names.reduce(text) { result, entry in
            entry.value.isEmpty ? result : result.replacingOccurrences(
                of: "\\bSpeaker \(entry.key)\\b",
                with: NSRegularExpression.escapedTemplate(for: entry.value),
                options: .regularExpression
            )
        }
    }
}

// MARK: - From the model's answer

extension MeetingNotes {
    struct Answer: Decodable {
        struct Item: Decodable {
            let text: String?
            let title: String?
            let owner: String?
            let due: String?
            let quote: String?
        }
        let title: String?
        let summary: String?
        let keyPoints: [String]?
        let decisions: [Item]?
        let tasks: [Item]?
        let questions: [Item]?
    }

    /// Checks the model's answer against the transcript instead of trusting it: quotes must exist,
    /// times come from where they were said, and a due date cannot be earlier than the meeting.
    init(answer: Answer, utterances: [TranscriptUtterance], meetingDate: Date, previous: MeetingNotes?,
         model: String, isFinal: Bool, now: Date = Date()) {
        let index = QuoteIndex(utterances)
        func items(_ raw: [Answer.Item]?, _ before: [Item]?) -> [Item] {
            (raw ?? []).prefix(100).compactMap { entry in
                guard let text = Self.clean(entry.text ?? entry.title) else { return nil }
                let quote = Self.clean(entry.quote)
                let atMs = quote.flatMap(index.time)
                let known = before?.first {
                    QuoteIndex.key($0.text) == QuoteIndex.key(text) || ($0.atMs != nil && $0.atMs == atMs)
                }
                return Item(text: text, owner: Self.clean(entry.owner),
                            due: Self.clean(entry.due).flatMap { Self.dueDate($0, meetingDate: meetingDate) },
                            quote: atMs == nil ? nil : quote, atMs: atMs, firstSeen: known?.firstSeen ?? now)
            }
        }
        title = Self.clean(answer.title) ?? "Meeting"
        summary = Self.clean(answer.summary) ?? ""
        keyPoints = (answer.keyPoints ?? []).prefix(100).compactMap(Self.clean)
        decisions = items(answer.decisions, previous?.decisions)
        tasks = items(answer.tasks, previous?.tasks)
        questions = items(answer.questions, previous?.questions)
        self.model = model
        self.isFinal = isFinal
        updatedAt = now
    }

    private static func clean(_ text: String?) -> String? {
        let trimmed = (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty || trimmed.lowercased() == "null" ? nil : String(trimmed.prefix(4000))
    }

    /// Meetings say "January 8", not the year, and models often pick the wrong one.
    static func dueDate(_ text: String, meetingDate: Date) -> String? {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.dateFormat = "yyyy-MM-dd"
        guard text.count == 10, var date = formatter.date(from: text) else { return nil }
        let calendar = Calendar(identifier: .gregorian)
        let meetingDay = calendar.startOfDay(for: meetingDate)
        while date < meetingDay {
            guard let next = calendar.date(byAdding: .year, value: 1, to: date) else { return nil }
            date = next
        }
        return formatter.string(from: date)
    }
}

/// Finds where a quote was said, ignoring case, accents, punctuation and speaker turns.
struct QuoteIndex {
    private var text = ""
    private var starts: [(offset: Int, ms: Int)] = []

    init(_ utterances: [TranscriptUtterance]) {
        var offset = 0
        for utterance in utterances {
            let key = Self.key(utterance.text)
            starts.append((offset, utterance.startMs))
            text += key
            offset += key.count
        }
    }

    func time(of quote: String) -> Int? {
        let key = Self.key(quote)
        guard key.count >= 4, let range = text.range(of: key) else { return nil }
        let offset = text.distance(from: text.startIndex, to: range.lowerBound)
        return starts.last { $0.offset <= offset }?.ms
    }

    static func key(_ text: String) -> String {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil).filter { $0.isLetter || $0.isNumber }
    }
}
