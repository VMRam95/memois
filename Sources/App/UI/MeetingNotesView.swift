import SwiftUI

/// The notes themselves. Used in the recording panel and in the recording's detail.
struct MeetingNotesView: View {
    let notes: MeetingNotes
    var names: [String: String] = [:]
    /// Items first seen after this moment are marked as new.
    var newSince: Date?
    var onSeek: ((Int) -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(named(notes.title))
                    .font(.system(size: 13, weight: .bold))
                    .foregroundStyle(.white)
                Text(named(notes.summary))
                    .font(.system(size: 12))
                    .foregroundStyle(.white.opacity(0.85))
            }
            if !notes.keyPoints.isEmpty {
                section("Key points", icon: "list.bullet") {
                    ForEach(notes.keyPoints, id: \.self) { point in
                        row(marker: "circle.fill", markerSize: 4) { Text(named(point)) }
                    }
                }
            }
            items("Decisions", icon: "checkmark.seal.fill", marker: "checkmark", notes.decisions)
            items("Tasks", icon: "checklist", marker: "square", notes.tasks)
            items("Open questions", icon: "questionmark.circle.fill", marker: "questionmark", notes.questions)
        }
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func items(_ title: String, icon: String, marker: String, _ list: [MeetingNotes.Item]) -> some View {
        if !list.isEmpty {
            section(title, icon: icon) {
                ForEach(list) { item in
                    row(marker: marker, markerSize: 9) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(named(item.text))
                            detail(item)
                        }
                    }
                    .help(item.quote.map { "“\(named($0))”" } ?? "Not found word for word in the transcript: check it")
                }
            }
        }
    }

    private func detail(_ item: MeetingNotes.Item) -> some View {
        HStack(spacing: 6) {
            if let newSince, item.firstSeen > newSince {
                Text("NEW")
                    .font(.system(size: 8, weight: .bold))
                    .foregroundStyle(.black)
                    .padding(.horizontal, 4)
                    .padding(.vertical, 1)
                    .background(Capsule().fill(Color(red: 0.3, green: 0.95, blue: 0.4)))
            }
            if let owner = item.owner { Label(named(owner), systemImage: "person.fill") }
            if let due = item.due { Label(due, systemImage: "calendar") }
            if let time = item.formattedTime, let atMs = item.atMs {
                if let onSeek {
                    Button { onSeek(atMs) } label: { Label(time, systemImage: "play.circle") }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Play from \(time)")
                } else {
                    Label(time, systemImage: "clock")
                }
            }
        }
        .labelStyle(CompactLabelStyle())
        .font(.system(size: 10, weight: .medium))
        .foregroundStyle(.white.opacity(0.55))
    }

    private func section(_ title: String, icon: String, @ViewBuilder content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(title, systemImage: icon)
                .font(.system(size: 11, weight: .bold))
                .foregroundStyle(Color(red: 0.0, green: 0.85, blue: 0.95))
                .accessibilityAddTraits(.isHeader)
            content()
        }
    }

    private func row(marker: String, markerSize: CGFloat, @ViewBuilder content: () -> some View) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: marker)
                .font(.system(size: markerSize, weight: .semibold))
                .foregroundStyle(.white.opacity(0.5))
                .frame(width: 10)
                .accessibilityHidden(true)
            content()
                .font(.system(size: 12))
                .foregroundStyle(.white.opacity(0.85))
        }
    }

    private func named(_ text: String) -> String { MeetingNotes.naming(text, names) }

    private struct CompactLabelStyle: LabelStyle {
        func makeBody(configuration: Configuration) -> some View {
            HStack(spacing: 2) { configuration.icon; configuration.title }
        }
    }
}

/// Live notes in the recording panel.
struct LiveNotesPanelView: View {
    @ObservedObject var service: LiveNotesService
    @ObservedObject var transcription: LiveTranscriptionService

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                if service.isUpdating { ProgressView().controlSize(.mini) }
                Text(statusLabel)
                Spacer()
                Text(String(format: "≈ $%.2f", transcription.costUSD + transcription.runningCostUSD + service.costUSD))
                    .help("Estimated AssemblyAI cost of this recording so far")
            }
            .font(.caption2)
            .foregroundStyle(.secondary)

            if let problem = connectionProblem ?? service.problem {
                Label(problem, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 10, weight: .medium))
                    .foregroundStyle(.orange)
                    .fixedSize(horizontal: false, vertical: true)
            }

            ScrollView {
                if let notes = service.notes {
                    MeetingNotesView(notes: notes, newSince: newSince)
                } else {
                    Text("The first notes appear after about a minute of conversation.")
                        .font(.callout)
                        .foregroundStyle(.tertiary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .padding(8)
        .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(.quaternary, lineWidth: 0.5))
    }

    /// What the latest update added. Nothing is "new" in the first notes.
    private var newSince: Date? {
        guard let notes = service.notes else { return nil }
        let items = notes.decisions + notes.tasks + notes.questions
        guard items.contains(where: { $0.firstSeen < notes.updatedAt }) else { return nil }
        return notes.updatedAt.addingTimeInterval(-1)
    }

    private var statusLabel: String {
        if service.isUpdating { return "Updating notes…" }
        guard let notes = service.notes else { return "Listening…" }
        return "Updated \(notes.updatedAt.formatted(date: .omitted, time: .shortened))"
    }

    private var connectionProblem: String? {
        switch transcription.status {
        case .error(let message): return "\(message). The recording goes on."
        case .connecting where !transcription.committedTurns.isEmpty: return "Connection lost, reconnecting. The recording goes on."
        default: return nil
        }
    }
}
