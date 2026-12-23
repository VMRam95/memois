import Sparkle
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Brand palette (from icon gradient)

private extension Color {
    static let brandCyan = Color(red: 0.0, green: 0.85, blue: 0.95)
    static let brandGreen = Color(red: 0.3, green: 0.95, blue: 0.4)
    static let brandYellow = Color(red: 1.0, green: 0.85, blue: 0.1)
    static let brandPink = Color(red: 1.0, green: 0.3, blue: 0.6)
    static let brandPurple = Color(red: 0.7, green: 0.45, blue: 1.0)

    // Dark surface colors
    static let surfaceBase = Color(red: 0.07, green: 0.07, blue: 0.08)       // #121214 main bg
    static let surfaceSidebar = Color(red: 0.09, green: 0.09, blue: 0.10)    // #171719 sidebar
    static let surfaceCard = Color(red: 0.11, green: 0.11, blue: 0.13)       // #1c1c21 cards
    static let surfaceInput = Color(red: 0.14, green: 0.14, blue: 0.16)      // #242429 inputs
}

private let brandGradient = LinearGradient(
    colors: [.brandCyan, .brandGreen, .brandYellow, .brandPink],
    startPoint: .leading,
    endPoint: .trailing
)

struct MainWindowView: View {
    @ObservedObject var model: AppModel
    @ObservedObject var settings: SettingsStore
    let updater: SPUUpdater
    @State private var selectedTab: SidebarTab = .recordings
    @State private var isRecordingShortcut = false
    @State private var isRecordingScreenshotShortcut = false
    @State private var availableDevices: [AudioDevice] = []
    @State private var searchText = ""
    @State private var searchResults: [Recording] = []
    @State private var filterTask: Task<Void, Never>?
    @State private var displayLimit = 10
    @State private var sidebarCollapsed = false
    @State private var isEditingAPIKey = false
    @State private var selectedRecording: Recording?
    @State private var editingNameID: UUID?
    @State private var editingNameText = ""
    @State private var sendingRecordingIDsByAgent: [HeadlessCodingAgent: Set<UUID>] = [:]
    @State private var executableResolutions: [HeadlessCodingAgent: HeadlessCodingAgentRunner.ExecutableResolution] = [:]
    @State private var isRefreshingExecutableResolutions = false
    @State private var pendingSendRequest: PendingSendRequest?
    @State private var extraPromptText: String = ""
    @State private var pendingDeleteRecording: Recording?
    @State private var showClearAllConfirm = false

    struct PendingSendRequest: Identifiable {
        let id = UUID()
        let agent: HeadlessCodingAgent
        let recording: Recording
        let directory: String
        let project: HeadlessCodingProject?

        var targetName: String {
            project?.name ?? URL(fileURLWithPath: directory).lastPathComponent
        }
    }

    private enum SidebarTab: String, CaseIterable, Identifiable {
        case recordings = "Recordings"
        case stats = "Usage"
        case projects = "Projects"
        case settings = "Settings"
        case permissions = "Permissions"

        var id: String { rawValue }

        var icon: String {
            switch self {
            case .recordings: "waveform.circle"
            case .stats: "chart.bar"
            case .projects: "folder.badge.gearshape"
            case .settings: "gearshape"
            case .permissions: "lock.shield"
            }
        }
    }

    private func refreshMicrophoneList() {
        availableDevices = AudioDevice.inputDevices()
        if let uid = settings.selectedMicrophoneUID,
           !availableDevices.contains(where: { $0.uid == uid }) {
            settings.selectedMicrophoneUID = nil
        }
    }

    private var maskedAPIKey: String {
        let key = settings.assemblyAIKey
        if key.count <= 8 { return String(repeating: "\u{2022}", count: key.count) }
        return key.prefix(4) + String(repeating: "\u{2022}", count: key.count - 8) + key.suffix(4)
    }

    // Cheap: when not searching, show the live list; when searching, show precomputed results.
    // The actual filtering happens off the keystroke path in `updateSearchResults()`.
    private var filteredRecordings: [Recording] {
        searchText.isEmpty ? model.recordings : searchResults
    }

    private var visibleRecordings: [Recording] {
        Array(filteredRecordings.prefix(displayLimit))
    }

    /// Recompute search results without blocking the keyboard: debounce briefly, then run the
    /// cheap prebuilt-index match. Cancels any in-flight computation when the query changes.
    private func updateSearchResults() {
        filterTask?.cancel()
        let query = searchText
        guard !query.isEmpty else { return } // empty query is handled live by `filteredRecordings`
        filterTask = Task { @MainActor in
            try? await Task.sleep(nanoseconds: 120_000_000) // 120ms debounce
            if Task.isCancelled || query != searchText { return }
            searchResults = model.recordingsMatching(query)
        }
    }

    var body: some View {
        HStack(spacing: 0) {
            sidebar
            contentArea
        }
        .frame(minWidth: 700, minHeight: 600)
        .background(Color.surfaceBase)
        .sheet(isPresented: $isRecordingShortcut) {
            ShortcutRecorderSheet(settings: settings, isPresented: $isRecordingShortcut)
        }
        .sheet(isPresented: $isRecordingScreenshotShortcut) {
            ShortcutRecorderSheet(
                title: "Record Screenshot Shortcut",
                currentDescription: settings.screenshotShortcutDescription,
                onSave: { keyCode, flags in settings.updateScreenshotShortcut(keyCode: keyCode, modifierFlags: flags) },
                onReset: { settings.resetScreenshotShortcutToDefault() },
                isPresented: $isRecordingScreenshotShortcut
            )
        }
        .sheet(item: $selectedRecording) { recording in
            RecordingDetailView(recording: recording, model: model)
        }
        .sheet(item: $pendingSendRequest) { request in
            extraPromptSheet(for: request)
        }
    }

    // MARK: - Sidebar

    private var sidebar: some View {
        VStack(spacing: 0) {
            // Collapse toggle
            HStack {
                if !sidebarCollapsed {
                    Spacer()
                }
                Button {
                    withAnimation(.spring(response: 0.3, dampingFraction: 0.8)) {
                        sidebarCollapsed.toggle()
                    }
                } label: {
                    Image(systemName: "sidebar.left")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(.white.opacity(0.3))
                        .frame(width: 26, height: 26)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .tooltip(sidebarCollapsed ? "Expand" : "Collapse")
                if sidebarCollapsed {
                    Spacer()
                }
            }
            .padding(.horizontal, 10)
            .padding(.top, 10)

            // App logo area — hidden when collapsed
            if !sidebarCollapsed {
                VStack(spacing: 5) {
                    Image(nsImage: NSApp.applicationIconImage)
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                        .frame(width: 50, height: 50)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    Text("Memois")
                        .font(.system(size: 14, weight: .semibold, design: .rounded))
                        .foregroundStyle(.white.opacity(0.9))
                    if let v = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String {
                        Text(v)
                            .font(.system(size: 10))
                            .foregroundStyle(.white.opacity(0.25))
                    }
                }
                .padding(.bottom, 16)
            }

            // Gradient line
            Rectangle()
                .fill(brandGradient)
                .frame(height: 1)
                .padding(.horizontal, sidebarCollapsed ? 10 : 20)
                .opacity(0.4)

            // Tabs
            VStack(spacing: 2) {
                ForEach(SidebarTab.allCases) { tab in
                    sidebarButton(tab)
                }
            }
            .padding(.horizontal, sidebarCollapsed ? 8 : 10)
            .padding(.top, 14)

            Spacer()

            // Status
            statusBar
        }
        .frame(width: sidebarCollapsed ? 54 : 200)
        .background(Color.surfaceSidebar)
    }

    @ViewBuilder
    private func sidebarButton(_ tab: SidebarTab) -> some View {
        let isSelected = selectedTab == tab

        Button {
            withAnimation(.easeInOut(duration: 0.12)) { selectedTab = tab }
        } label: {
            Group {
                if sidebarCollapsed {
                    Image(systemName: tab.icon)
                        .font(.system(size: 15))
                        .frame(width: 36, height: 34)
                        .tooltip(tab.rawValue)
                } else {
                    HStack(spacing: 9) {
                        Image(systemName: tab.icon)
                            .font(.system(size: 12))
                            .frame(width: 18)
                        Text(tab.rawValue)
                            .font(.system(size: 13, weight: .medium))
                        Spacer()
                        if tab == .recordings && !model.recordings.isEmpty {
                            Text("\(model.recordings.count)")
                                .font(.system(size: 10, weight: .bold))
                                .monospacedDigit()
                                .foregroundStyle(.white.opacity(0.8))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Capsule().fill(.white.opacity(0.12)))
                        }
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 7)
                }
            }
            .contentShape(Rectangle())
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(isSelected ? .white.opacity(0.08) : .clear)
            )
            .foregroundStyle(isSelected ? .white : .white.opacity(0.45))
        }
        .buttonStyle(.plain)
    }

    private var statusBar: some View {
        VStack(spacing: 0) {
            Rectangle()
                .fill(.white.opacity(0.06))
                .frame(height: 1)

            HStack(spacing: 6) {
                Circle()
                    .fill(statusColor)
                    .frame(width: 6, height: 6)
                if !sidebarCollapsed {
                    Text(model.statusMessage)
                        .font(.system(size: 10))
                        .foregroundStyle(.white.opacity(0.35))
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, sidebarCollapsed ? 0 : 14)
            .padding(.vertical, 10)
        }
    }

    private var statusColor: Color {
        switch model.sessionState {
        case .idle: .brandGreen
        case .preparing: .brandYellow
        case .recording: .brandYellow
        case .error: .brandPink
        }
    }

    // MARK: - Content Area

    private var contentArea: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                switch selectedTab {
                case .recordings: recordingsContent
                case .stats: statsContent
                case .projects: projectsContent
                case .settings: settingsContent
                case .permissions: permissionsContent
                }
            }
            .padding(28)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color.surfaceBase)
    }

    // MARK: - Recordings

    private var recordingsContent: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(alignment: .firstTextBaseline) {
                Text("Recordings")
                    .font(.system(size: 22, weight: .bold))
                    .foregroundStyle(.white)
                if !filteredRecordings.isEmpty {
                    Text("\(filteredRecordings.count)")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(.white.opacity(0.3))
                }
                Spacer()
                if !model.recordings.isEmpty {
                    Button("Clear All", role: .destructive) {
                        showClearAllConfirm = true
                    }
                    .controlSize(.small)
                    .pointerCursor()
                    .tooltip("Delete all recordings permanently — audio, transcripts and screenshots", alignment: .topTrailing)
                    .confirmationDialog(
                        "Delete all \(model.recordings.count) recordings?",
                        isPresented: $showClearAllConfirm,
                        titleVisibility: .visible
                    ) {
                        Button("Delete All", role: .destructive) {
                            for recording in model.recordings {
                                model.deleteRecording(id: recording.id)
                            }
                        }
                        Button("Cancel", role: .cancel) {}
                    } message: {
                        Text("This will permanently delete every recording — audio, transcripts and screenshots. This cannot be undone.")
                    }
                }
            }

            // Actions
            HStack(spacing: 8) {
                Button {
                    model.handleShortcutPressed()
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: model.sessionState == .recording ? "stop.fill" : "circle.fill")
                            .font(.system(size: 8))
                            .foregroundStyle(model.sessionState == .recording ? .white : .red)
                        Text(model.sessionState == .recording ? "Stop" : "Record")
                            .font(.system(size: 12, weight: .medium))
                    }
                    .foregroundStyle(.white.opacity(0.8))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(model.sessionState == .recording ? Color.brandPink.opacity(0.3) : .white.opacity(0.08))
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .pointerCursor()
                .tooltip(model.sessionState == .recording
                    ? "Stop the current recording"
                    : "Start a new recording (mic + system audio)",
                    alignment: .topLeading
                )

                Button {
                    let panel = NSOpenPanel()
                    panel.allowedContentTypes = [.audio, .movie]
                    panel.allowsMultipleSelection = false
                    panel.canChooseDirectories = false
                    panel.message = "Select an audio file to import"
                    if panel.runModal() == .OK, let url = panel.url {
                        model.importAudio(from: url)
                    }
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "square.and.arrow.down")
                            .font(.system(size: 10))
                        Text("Import Audio")
                            .font(.system(size: 12, weight: .medium))
                    }
                    .foregroundStyle(.white.opacity(0.8))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(.white.opacity(0.08))
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .pointerCursor()
                .tooltip("Import an external audio or video file as a new recording", alignment: .topLeading)

                Spacer()
            }

            // Search
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 12))
                    .foregroundStyle(.white.opacity(0.3))
                TextField("Search...", text: $searchText)
                    .textFieldStyle(.plain)
                    .font(.system(size: 13))
                if !searchText.isEmpty {
                    Button {
                        searchText = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(.white.opacity(0.3))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Color.surfaceCard)
            )
            .onChange(of: searchText) {
                displayLimit = 10
                updateSearchResults()
            }
            .onChange(of: model.searchIndexVersion) { updateSearchResults() }

            if model.isSavingRecording {
                savingSkeletonRow()
            }

            if filteredRecordings.isEmpty && !model.isSavingRecording {
                VStack(spacing: 8) {
                    Text(searchText.isEmpty ? "No recordings yet" : "No results")
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(.white.opacity(0.25))
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 50)
            } else if !filteredRecordings.isEmpty {
                LazyVStack(spacing: 8) {
                    ForEach(visibleRecordings) { recording in
                        recordingRow(recording)
                    }

                    if visibleRecordings.count < filteredRecordings.count {
                        Button {
                            displayLimit += 10
                        } label: {
                            Text("Show more (\(filteredRecordings.count - visibleRecordings.count))")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(.white.opacity(0.4))
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 10)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .confirmationDialog(
            pendingDeleteRecording.map { "Delete \"\($0.name ?? $0.createdAt.formatted(date: .abbreviated, time: .shortened))\"?" } ?? "",
            isPresented: Binding(
                get: { pendingDeleteRecording != nil },
                set: { if !$0 { pendingDeleteRecording = nil } }
            ),
            titleVisibility: .visible,
            presenting: pendingDeleteRecording
        ) { recording in
            Button("Delete", role: .destructive) {
                model.deleteRecording(id: recording.id)
                pendingDeleteRecording = nil
            }
            Button("Cancel", role: .cancel) {
                pendingDeleteRecording = nil
            }
        } message: { _ in
            Text("This will permanently delete the audio, transcript and any screenshots for this recording. This cannot be undone.")
        }
    }

    private func recordingRow(_ recording: Recording) -> some View {
        let isProcessed = recording.isProcessed
        return VStack(alignment: .leading, spacing: 8) {
            // Recording name — editable inline
            HStack(spacing: 4) {
                if editingNameID == recording.id {
                    TextField("Recording name...", text: $editingNameText, onCommit: {
                        model.renameRecording(id: recording.id, name: editingNameText)
                        editingNameID = nil
                    })
                    .textFieldStyle(.plain)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .background(
                        RoundedRectangle(cornerRadius: 4, style: .continuous)
                            .fill(Color.surfaceInput)
                    )

                    Button {
                        model.renameRecording(id: recording.id, name: editingNameText)
                        editingNameID = nil
                    } label: {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 12))
                            .foregroundStyle(Color.brandGreen)
                    }
                    .buttonStyle(.plain)
                } else {
                    Text(recording.name ?? recording.createdAt.formatted(date: .abbreviated, time: .shortened))
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.white.opacity(recording.name != nil ? 0.9 : 0.6))
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .onTapGesture(count: 2) {
                            editingNameText = recording.name ?? ""
                            editingNameID = recording.id
                        }
                        .tooltip("Double-click to rename")

                    Button {
                        editingNameText = recording.name ?? ""
                        editingNameID = recording.id
                    } label: {
                        Image(systemName: "square.and.pencil")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(.white.opacity(0.55))
                            .frame(width: 22, height: 22)
                            .background(
                                RoundedRectangle(cornerRadius: 5, style: .continuous)
                                    .fill(.white.opacity(0.06))
                            )
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .pointerCursor()
                    .tooltip("Rename")

                    Spacer(minLength: 8)

                    Text(recording.formattedDuration)
                        .font(.system(size: 10, weight: .bold, design: .monospaced))
                        .foregroundStyle(.white.opacity(0.7))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(.white.opacity(0.08)))

                    statusBadge(for: recording)
                }
            }

            if recording.name != nil {
                Text(recording.createdAt.formatted(date: .abbreviated, time: .shortened))
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(.white.opacity(0.6))
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            // Show error message if failed
            if recording.transcriptionStatus == .failed, let error = recording.transcriptionError {
                Text(error)
                    .font(.system(size: 11))
                    .foregroundStyle(Color.brandPink.opacity(0.8))
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            // Progress bar for transcription in progress
            if recording.transcriptionStatus == .uploading || recording.transcriptionStatus == .processing {
                VStack(alignment: .leading, spacing: 4) {
                    Text(recording.transcriptionStatus == .uploading ? "Uploading audio..." : "Transcribing...")
                        .font(.system(size: 10))
                        .foregroundStyle(.white.opacity(0.5))
                    ProgressView()
                        .progressViewStyle(.linear)
                        .tint(Color.brandCyan)
                }
            }

            HStack(spacing: 8) {
                Button {
                    model.showInFinder(recording: recording)
                } label: {
                    Image(systemName: "folder")
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(.white.opacity(0.55))
                        .frame(width: 16, height: 16)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(.white.opacity(0.06))
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .pointerCursor()
                .tooltip(recording.transcriptionURL != nil ? "Reveal transcript in Finder" : "Reveal recording in Finder", alignment: .topLeading)

                Spacer()

                if recording.needsRepair || model.repairingRecordingIDs.contains(recording.id) {
                    Button {
                        model.repairRecording(id: recording.id)
                    } label: {
                        HStack(spacing: 4) {
                            if model.repairingRecordingIDs.contains(recording.id) {
                                ProgressView()
                                    .controlSize(.small)
                                    .scaleEffect(0.6)
                                Text("Repairing...")
                                    .font(.system(size: 11, weight: .medium))
                            } else {
                                Image(systemName: "wrench")
                                    .font(.system(size: 10))
                                Text("Repair")
                                    .font(.system(size: 11, weight: .medium))
                            }
                        }
                        .foregroundStyle(.white.opacity(0.8))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.brandYellow.opacity(0.2))
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .pointerCursor()
                    .disabled(model.repairingRecordingIDs.contains(recording.id))
                    .tooltip("Repair this recording — rebuilds the audio file from chunks if it's missing or corrupted", alignment: .topTrailing)
                }

                if recording.transcriptionStatus == .none || recording.transcriptionStatus == .failed || recording.transcriptionStatus == .processing {
                    Button {
                        model.transcribe(recordingID: recording.id)
                    } label: {
                        Text(recording.transcriptionStatus == .processing ? "Retry" : "Transcribe")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(.white.opacity(0.8))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 4)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(Color.brandCyan.opacity(0.2))
                            )
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .pointerCursor()
                    .tooltip(recording.transcriptionStatus == .processing
                        ? "Retry transcription — re-uploads the audio to AssemblyAI"
                        : "Transcribe this recording with AssemblyAI",
                        alignment: .topTrailing
                    )
                }

                if recording.transcriptionStatus == .completed {
                    Button {
                        if let text = model.buildCopyText(for: recording) {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(text, forType: .string)
                        }
                    } label: {
                        Image(systemName: "doc.on.doc")
                            .font(.system(size: 11, weight: .medium))
                            .frame(width: 16, height: 16)
                            .foregroundStyle(.white.opacity(0.8))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(Color.brandYellow.opacity(0.15))
                            )
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .pointerCursor()
                    .tooltip("Copy the full transcript (with title and screenshot paths) to the clipboard", alignment: .topTrailing)

                    manuallyProcessedToggle(for: recording)

                    ForEach(HeadlessCodingAgent.allCases) { agent in
                        sendToAgentMenu(agent, for: recording)
                    }

                    Button {
                        selectedRecording = recording
                    } label: {
                        Image(systemName: "doc.text.magnifyingglass")
                            .font(.system(size: 11, weight: .medium))
                            .frame(width: 16, height: 16)
                            .foregroundStyle(.white.opacity(0.8))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 7)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(Color.brandGreen.opacity(0.2))
                            )
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .pointerCursor()
                    .tooltip("Open the transcript viewer with playback, search and speaker editing", alignment: .topTrailing)
                }

                Button {
                    pendingDeleteRecording = recording
                } label: {
                    Image(systemName: "trash")
                        .font(.system(size: 11))
                        .foregroundStyle(Color.brandPink.opacity(0.7))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 7)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .pointerCursor()
                .tooltip("Delete this recording permanently (audio, transcript, screenshots)", alignment: .topTrailing)
            }
        }
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(isProcessed ? Color.surfaceCard.opacity(0.4) : Color.surfaceCard)
        )
        .opacity(isProcessed ? 0.55 : 1.0)
        .animation(.easeInOut(duration: 0.2), value: isProcessed)
    }

    private func savingSkeletonRow() -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                RoundedRectangle(cornerRadius: 4, style: .continuous)
                    .fill(.white.opacity(0.08))
                    .frame(width: 140, height: 14)

                Spacer()

                RoundedRectangle(cornerRadius: 4, style: .continuous)
                    .fill(.white.opacity(0.06))
                    .frame(width: 50, height: 12)
            }

            HStack(spacing: 8) {
                RoundedRectangle(cornerRadius: 4, style: .continuous)
                    .fill(.white.opacity(0.06))
                    .frame(width: 100, height: 12)

                Spacer()

                ProgressView()
                    .controlSize(.small)
                    .scaleEffect(0.7)

                Text("Saving…")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.white.opacity(0.4))
            }
        }
        .padding(14)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Color.surfaceCard)
        )
        .opacity(0.7)
        .shimmering()
    }

    private func manuallyProcessedToggle(for recording: Recording) -> some View {
        let isProcessed = recording.manuallyProcessedAt != nil
        return Button {
            model.toggleManuallyProcessed(recordingID: recording.id)
        } label: {
            Image(systemName: isProcessed ? "checkmark.circle.fill" : "checkmark.circle")
                .font(.system(size: 11, weight: .medium))
                .frame(width: 16, height: 16)
                .foregroundStyle(isProcessed ? Color.brandPurple : .white.opacity(0.8))
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(Color.brandPurple.opacity(isProcessed ? 0.25 : 0.1))
                )
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .pointerCursor()
        .tooltip(isProcessed
            ? "Manually unmark as processed — recording will appear active again in the list"
            : "Manually mark as processed — recording fades out as 'done'",
            alignment: .topTrailing
        )
    }

    private func statusBadge(for recording: Recording) -> some View {
        let (label, color): (String, Color) = {
            if recording.isProcessed {
                return ("Processed", .brandPurple)
            }
            switch recording.transcriptionStatus {
            case .none: return ("Recorded", .brandYellow)
            case .uploading, .processing: return ("Transcribing", .brandCyan)
            case .completed: return ("Transcribed", .brandGreen)
            case .failed: return ("Failed", .brandPink)
            }
        }()

        return Text(label)
            .font(.system(size: 10, weight: .bold))
            .textCase(.uppercase)
            .tracking(0.5)
            .foregroundStyle(color.opacity(0.9))
            .padding(.horizontal, 8)
            .padding(.vertical, 2)
            .background(Capsule().fill(color.opacity(0.15)))
    }

    // MARK: - Stats

    private var statsContent: some View {
        let stats = model.transcriptionStats.stats

        return VStack(alignment: .leading, spacing: 20) {
            Text("Usage & Statistics")
                .font(.system(size: 22, weight: .bold))
                .foregroundStyle(.white.opacity(0.95))

            // Overview card
            card {
                VStack(alignment: .leading, spacing: 14) {
                    Text("Transcription Usage")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.white.opacity(0.9))

                    HStack(spacing: 24) {
                        statItem(value: "\(stats.totalTranscriptions)", label: "Transcriptions")
                        statItem(value: stats.formattedTotalDuration, label: "Total Transcribed")
                        statItem(
                            value: stats.estimatedCostUSD < 50.0 ? "$0.00" : String(format: "$%.2f", stats.estimatedCostUSD - 50.0),
                            label: stats.estimatedCostUSD < 50.0 ? "Cost (Free Tier)" : "Cost (Paid)"
                        )
                    }

                    if let lastDate = stats.lastTranscriptionDate {
                        Divider().opacity(0.3)
                        HStack {
                            Text("Last transcription")
                                .font(.system(size: 11))
                                .foregroundStyle(.white.opacity(0.4))
                            Spacer()
                            Text(lastDate.formatted(date: .abbreviated, time: .shortened))
                                .font(.system(size: 11))
                                .foregroundStyle(.white.opacity(0.6))
                        }
                    }
                }
            }

            // Per-model breakdown
            if !stats.totalByModel.isEmpty {
                card {
                    VStack(alignment: .leading, spacing: 12) {
                        Text("By Model")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(.white.opacity(0.9))

                        ForEach(stats.totalByModel.keys.sorted(), id: \.self) { model in
                            let count = stats.totalByModel[model] ?? 0
                            let duration = stats.formattedDuration(for: model)
                            let modelLabel = TranscriptionModel.label(forRecordedID: model)

                            HStack {
                                Circle()
                                    .fill(model == TranscriptionModel.stt37.rawValue ? Color.brandCyan : Color.brandYellow)
                                    .frame(width: 8, height: 8)
                                Text(modelLabel)
                                    .font(.system(size: 12, weight: .medium))
                                    .foregroundStyle(.white.opacity(0.7))
                                Spacer()
                                Text("\(count) runs")
                                    .font(.system(size: 11))
                                    .foregroundStyle(.white.opacity(0.4))
                                Text(duration)
                                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                                    .foregroundStyle(.white.opacity(0.6))
                            }
                        }
                    }
                }
            }

            // Recording stats
            card {
                VStack(alignment: .leading, spacing: 12) {
                    Text("Recordings")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.white.opacity(0.9))

                    let totalRecorded = model.recordings.reduce(0.0) { $0 + $1.durationSeconds }
                    let transcribed = model.recordings.filter { $0.transcriptionStatus == .completed }.count
                    let pending = model.recordings.filter { $0.transcriptionStatus == .none }.count

                    HStack(spacing: 24) {
                        statItem(value: "\(model.recordings.count)", label: "Total")
                        statItem(value: formatRecordingDuration(totalRecorded), label: "Recorded")
                        statItem(value: "\(transcribed)", label: "Transcribed")
                        if pending > 0 {
                            statItem(value: "\(pending)", label: "Pending")
                        }
                    }
                }
            }

            // Free tier info
            card {
                VStack(alignment: .leading, spacing: 8) {
                    HStack {
                        Image(systemName: "gift")
                            .font(.system(size: 12))
                            .foregroundStyle(Color.brandGreen)
                        Text("AssemblyAI Free Tier")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(.white.opacity(0.9))
                    }
                    Text("$50 in free credits (~185 hours of transcription). No credit card required.")
                        .font(.system(size: 11))
                        .foregroundStyle(.white.opacity(0.4))

                    let usedPct = min(stats.estimatedCostUSD / 50.0, 1.0)
                    let remaining = max(50.0 - stats.estimatedCostUSD, 0)
                    VStack(alignment: .leading, spacing: 4) {
                        ProgressView(value: usedPct)
                            .tint(usedPct < 0.8 ? Color.brandGreen : Color.brandPink)
                        HStack {
                            Text(String(format: "$%.2f remaining", remaining))
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(remaining > 10 ? Color.brandGreen.opacity(0.8) : Color.brandPink.opacity(0.8))
                            Spacer()
                            Text(String(format: "$%.4f of $50.00 used", stats.estimatedCostUSD))
                                .font(.system(size: 10, design: .monospaced))
                                .foregroundStyle(.white.opacity(0.4))
                        }
                    }
                }
            }
        }
    }

    private func statItem(value: String, label: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(value)
                .font(.system(size: 16, weight: .bold, design: .monospaced))
                .foregroundStyle(.white.opacity(0.9))
            Text(label)
                .font(.system(size: 10))
                .foregroundStyle(.white.opacity(0.4))
        }
    }

    private func formatRecordingDuration(_ seconds: Double) -> String {
        let hours = Int(seconds) / 3600
        let minutes = (Int(seconds) % 3600) / 60
        if hours > 0 {
            return String(format: "%dh %dm", hours, minutes)
        }
        return String(format: "%dm", minutes)
    }

    // MARK: - Settings

    private var settingsContent: some View {
        VStack(alignment: .leading, spacing: 20) {
            Text("Settings")
                .font(.system(size: 22, weight: .bold))
                .foregroundStyle(.white)

            // General
            card {
                VStack(alignment: .leading, spacing: 10) {
                    Text("General")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.white.opacity(0.9))

                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Start at login")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(.white.opacity(0.7))
                            Text("Launch Memois automatically when you log in")
                                .font(.system(size: 10))
                                .foregroundStyle(.white.opacity(0.3))
                        }
                        Spacer()
                        Toggle("", isOn: Binding(
                            get: { settings.startAtLogin },
                            set: { settings.startAtLogin = $0 }
                        ))
                        .toggleStyle(.switch)
                        .labelsHidden()
                        .controlSize(.small)
                    }

                    Divider().opacity(0.3)

                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Hide Dock icon")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(.white.opacity(0.7))
                            Text("Only show in the menu bar")
                                .font(.system(size: 10))
                                .foregroundStyle(.white.opacity(0.3))
                        }
                        Spacer()
                        Toggle("", isOn: Binding(
                            get: { settings.hideDockIcon },
                            set: { settings.hideDockIcon = $0 }
                        ))
                        .toggleStyle(.switch)
                        .labelsHidden()
                        .controlSize(.small)
                    }
                }
            }

            // API Key
            card {
                VStack(alignment: .leading, spacing: 8) {
                    Text("AssemblyAI API Key")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.white.opacity(0.9))

                    if settings.assemblyAIKey.isEmpty || isEditingAPIKey {
                        SecureField("Paste your AssemblyAI key", text: Binding(
                            get: { settings.assemblyAIKey },
                            set: { settings.assemblyAIKey = $0 }
                        ))
                        .textFieldStyle(.plain)
                        .padding(8)
                        .background(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(Color.surfaceInput)
                        )

                        if isEditingAPIKey && !settings.assemblyAIKey.isEmpty {
                            HStack {
                                Spacer()
                                Button("Done") { isEditingAPIKey = false }
                                    .controlSize(.small)
                            }
                        }
                    } else {
                        HStack(spacing: 10) {
                            HStack(spacing: 4) {
                                Text(maskedAPIKey)
                                    .font(.system(size: 13, design: .monospaced))
                                    .foregroundStyle(.white.opacity(0.5))
                            }
                            .padding(8)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .fill(Color.surfaceInput)
                            )

                            Button("Edit") { isEditingAPIKey = true }
                                .controlSize(.small)
                        }
                    }

                    Text("[Get a free API key at assemblyai.com](https://www.assemblyai.com/dashboard)")
                        .font(.system(size: 11))
                        .foregroundStyle(.white.opacity(0.3))
                }
            }

            // Shortcut
            card {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Recording Shortcut")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.white.opacity(0.9))
                    HStack(spacing: 12) {
                        keycapRow(settings.shortcutDescription)
                        Spacer()
                        Button("Record") { isRecordingShortcut = true }
                        Button("Reset") { settings.resetShortcutToDefault() }
                    }
                }
            }

            // Screenshot Shortcut
            card {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Screenshot Shortcut")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.white.opacity(0.9))
                    Text("Capture a screen region while recording")
                        .font(.system(size: 11))
                        .foregroundStyle(.white.opacity(0.3))
                    HStack(spacing: 12) {
                        keycapRow(settings.screenshotShortcutDescription)
                        Spacer()
                        Button("Record") { isRecordingScreenshotShortcut = true }
                        Button("Reset") { settings.resetScreenshotShortcutToDefault() }
                    }
                }
            }

            // Microphone
            card {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Microphone")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.white.opacity(0.9))
                    HStack {
                        Picker("", selection: Binding(
                            get: { settings.selectedMicrophoneUID ?? "" },
                            set: { settings.selectedMicrophoneUID = $0.isEmpty ? nil : $0 }
                        )) {
                            Text("System Default").tag("")
                            ForEach(availableDevices) { d in
                                Text(d.name).tag(d.uid)
                            }
                        }
                        .labelsHidden()
                        Button("Refresh") { refreshMicrophoneList() }
                    }
                    Toggle(isOn: $settings.confirmMicBeforeRecording) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Confirm microphone before recording")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(.white.opacity(0.85))
                            Text("Show a preflight panel with the mic picker and live levels before each recording.")
                                .font(.system(size: 10))
                                .foregroundStyle(.white.opacity(0.45))
                        }
                    }
                    .toggleStyle(.switch)
                    .controlSize(.small)
                }
            }
            .onAppear { refreshMicrophoneList() }

            // Transcription
            card {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Transcription")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.white.opacity(0.9))

                    HStack {
                        Text("Model")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(.white.opacity(0.7))
                        Spacer()
                        Picker("", selection: Binding(
                            get: { settings.transcriptionModel },
                            set: { settings.transcriptionModel = $0 }
                        )) {
                            ForEach(SettingsStore.availableModels, id: \.id) { model in
                                Text(model.label).tag(model.id)
                            }
                        }
                        .labelsHidden()
                        .frame(width: 200)
                    }

                    Divider().opacity(0.3)

                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Speaker Diarization")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(.white.opacity(0.7))
                            Text("Identify different speakers in the transcript")
                                .font(.system(size: 10))
                                .foregroundStyle(.white.opacity(0.3))
                        }
                        Spacer()
                        Toggle("", isOn: Binding(
                            get: { settings.speakerDiarization },
                            set: { settings.speakerDiarization = $0 }
                        ))
                        .toggleStyle(.switch)
                        .labelsHidden()
                        .controlSize(.small)
                    }
                }
            }

            // Live notes
            card {
                HStack(alignment: .top) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Live notes")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(.white.opacity(0.9))
                        Text("While you record, writes a summary, decisions, tasks and open questions, updated every minute and saved with the recording.")
                            .font(.system(size: 11))
                            .foregroundStyle(.white.opacity(0.6))
                        Text(String(format: "Sends your microphone and the system audio to AssemblyAI with your key. About $%.2f per hour.",
                                    LiveTranscriptionService.pricePerHourUSD * 2 + LiveTranscriptionService.speakersPricePerHourUSD + LiveNotesService.typicalPricePerHourUSD))
                            .font(.system(size: 10))
                            .foregroundStyle(.white.opacity(0.45))
                    }
                    .fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    Toggle("Live notes", isOn: $settings.liveNotesEnabled)
                        .toggleStyle(.switch)
                        .labelsHidden()
                        .controlSize(.small)
                }
            }

            // Sounds
            card {
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        Text("Sound Effects")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(.white.opacity(0.9))
                        Spacer()
                        Toggle("", isOn: Binding(
                            get: { settings.soundEffectsEnabled },
                            set: { settings.soundEffectsEnabled = $0 }
                        ))
                        .toggleStyle(.switch)
                        .labelsHidden()
                        .controlSize(.small)
                    }

                    if settings.soundEffectsEnabled {
                        Divider().opacity(0.3)

                        soundRow(
                            "Start recording",
                            selection: Binding(
                                get: { settings.startRecordingSound },
                                set: { settings.startRecordingSound = $0 }
                            )
                        )
                        soundRow(
                            "Stop recording",
                            selection: Binding(
                                get: { settings.stopRecordingSound },
                                set: { settings.stopRecordingSound = $0 }
                            )
                        )
                    }
                }
            }

            // Recording Indicator
            card {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Recording Indicator")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.white.opacity(0.9))

                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Allow free positioning")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(.white.opacity(0.7))
                            Text("Drag the indicator anywhere on screen")
                                .font(.system(size: 10))
                                .foregroundStyle(.white.opacity(0.3))
                        }
                        Spacer()
                        Toggle("", isOn: Binding(
                            get: { settings.floatingPanelFreePosition },
                            set: { settings.floatingPanelFreePosition = $0 }
                        ))
                        .toggleStyle(.switch)
                        .labelsHidden()
                        .controlSize(.small)
                    }

                    if settings.floatingPanelFreePosition && settings.floatingPanelX != nil {
                        HStack {
                            Spacer()
                            Button("Reset to default") {
                                settings.resetFloatingPanelPosition()
                            }
                            .controlSize(.small)
                        }
                    }
                }
            }

            // Updates
            card {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Updates")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.white.opacity(0.9))

                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Check for updates")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(.white.opacity(0.7))
                            Text("Download and install the latest version")
                                .font(.system(size: 10))
                                .foregroundStyle(.white.opacity(0.3))
                        }
                        Spacer()
                        Button {
                            updater.checkForUpdates()
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "arrow.triangle.2.circlepath")
                                    .font(.system(size: 10))
                                Text("Check Now")
                                    .font(.system(size: 11, weight: .medium))
                            }
                        }
                        .controlSize(.small)
                    }
                }
            }
        }
        .onAppear(perform: refreshExecutableResolutions)
        .onChange(of: settings.claudeExecutablePathOverride) {
            refreshExecutableResolutions()
        }
        .onChange(of: settings.codexExecutablePathOverride) {
            refreshExecutableResolutions()
        }
    }

    private var projectsContent: some View {
        VStack(alignment: .leading, spacing: 20) {
            Text("Projects")
                .font(.system(size: 22, weight: .bold))
                .foregroundStyle(.white)

            card {
                VStack(alignment: .leading, spacing: 10) {
                    Text("Prompt Templates")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(.white.opacity(0.9))

                    Text("Each saved project can define its own custom prompt. Use variables like {{meetingName}} and {{transcriptDate}} to personalize what gets sent to Claude or Codex.")
                        .font(.system(size: 11))
                        .foregroundStyle(.white.opacity(0.35))

                    Text("Available variables: {{meetingName}}, {{transcriptDate}}. The transcript is always attached automatically.")
                        .font(.system(size: 10))
                        .foregroundStyle(.white.opacity(0.25))
                }
            }

            ForEach(HeadlessCodingAgent.allCases) { agent in
                card {
                    headlessCodingProjectsSection(for: agent)
                }
            }

            card {
                executablePathsSection
            }
        }
        .onAppear(perform: refreshExecutableResolutions)
        .onChange(of: settings.claudeExecutablePathOverride) {
            refreshExecutableResolutions()
        }
        .onChange(of: settings.codexExecutablePathOverride) {
            refreshExecutableResolutions()
        }
    }

    private func soundRow(_ label: String, selection: Binding<String>) -> some View {
        HStack {
            Text(label)
                .font(.system(size: 12))
                .foregroundStyle(.white.opacity(0.5))
            Spacer()
            Picker("", selection: selection) {
                ForEach(SoundEffectPlayer.availableSounds, id: \.self) { s in
                    Text(s).tag(s)
                }
            }
            .labelsHidden()
            .frame(width: 110)
            Button {
                SoundEffectPlayer().preview(selection.wrappedValue)
            } label: {
                Image(systemName: "play.fill")
                    .font(.system(size: 11))
                    .foregroundStyle(.white.opacity(0.5))
                    .frame(width: 28, height: 28)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(Color.surfaceInput)
                    )
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .tooltip("Preview")
        }
    }

    private func headlessCodingProjectsSection(for agent: HeadlessCodingAgent) -> some View {
        let projects = settings.projects(for: agent)

        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(agent.projectSettingsTitle)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(.white.opacity(0.9))
                Spacer()
                Button {
                    addProject(for: agent)
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "plus")
                            .font(.system(size: 9))
                        Text("Add")
                            .font(.system(size: 11, weight: .medium))
                    }
                }
                .controlSize(.small)
            }

            Text(agent.projectSettingsDescription)
                .font(.system(size: 10))
                .foregroundStyle(.white.opacity(0.3))

            if projects.isEmpty {
                Text("No projects configured")
                    .font(.system(size: 11))
                    .foregroundStyle(.white.opacity(0.2))
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
            } else {
                ForEach(projects) { project in
                    headlessCodingProjectRow(project, agent: agent)
                }
            }
        }
    }

    private var executablePathsSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("CLI Paths")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(.white.opacity(0.9))
                Spacer()
                Button("Refresh") {
                    refreshExecutableResolutions()
                }
                .controlSize(.small)
            }

            Text("Auto-detect the Claude and Codex executables, or override them manually.")
                .font(.system(size: 10))
                .foregroundStyle(.white.opacity(0.3))

            ForEach(HeadlessCodingAgent.allCases) { agent in
                executablePathRow(for: agent)
            }
        }
    }

    private func executablePathRow(for agent: HeadlessCodingAgent) -> some View {
        let resolution = executableResolutions[agent]
        let overridePath = settings.executablePathOverride(for: agent)
        let overrideText = Binding(
            get: { overridePath ?? "" },
            set: { settings.setExecutablePathOverride($0, for: agent) }
        )

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(agent.displayName)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(.white.opacity(0.85))

                if isRefreshingExecutableResolutions && resolution == nil {
                    executablePathBadge("Scanning", color: .white.opacity(0.7))
                } else if resolution?.isUsingOverride == true {
                    executablePathBadge("Custom", color: .brandCyan)
                } else if resolution?.selectedPath != nil {
                    executablePathBadge("Auto", color: .brandGreen)
                } else {
                    executablePathBadge("Missing", color: .brandYellow)
                }

                Spacer()
            }

            executablePathInfoRow(
                label: "Using",
                value: resolution?.selectedPath ?? (isRefreshingExecutableResolutions ? "Scanning..." : "Not found")
            )

            executablePathInfoRow(
                label: "Detected",
                value: resolution?.autoDetectedPath ?? (isRefreshingExecutableResolutions ? "Scanning..." : "Not found")
            )

            VStack(alignment: .leading, spacing: 6) {
                Text("Custom override")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.white.opacity(0.5))

                HStack(spacing: 8) {
                    TextField("Leave empty to use auto-detected path", text: overrideText)
                        .textFieldStyle(.plain)
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(.white.opacity(0.78))
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .background(
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(Color.surfaceInput)
                        )

                    Button("Browse") {
                        chooseExecutablePath(for: agent)
                    }
                    .controlSize(.small)

                    Button("Clear") {
                        settings.setExecutablePathOverride(nil, for: agent)
                    }
                    .controlSize(.small)
                    .disabled(settings.executablePathOverride(for: agent) == nil)
                }
            }

            if resolution?.overridePath != nil && resolution?.isUsingOverride == false {
                Text("The custom path was not found or is not executable, so Memois will use the detected path instead.")
                    .font(.system(size: 10))
                    .foregroundStyle(Color.brandYellow.opacity(0.85))
            }
        }
        .padding(.vertical, 4)
    }

    private func executablePathInfoRow(label: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(.white.opacity(0.5))

            Text(value)
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(.white.opacity(0.72))
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(Color.surfaceInput)
                )
                .textSelection(.enabled)
        }
    }

    private func executablePathBadge(_ title: String, color: Color) -> some View {
        Text(title)
            .font(.system(size: 9, weight: .bold))
            .foregroundStyle(color)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(
                Capsule(style: .continuous)
                    .fill(color.opacity(0.12))
            )
    }

    private func addProject(for agent: HeadlessCodingAgent) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.message = agent.chooseDirectoryMessage
        if panel.runModal() == .OK, let url = panel.url {
            let name = url.lastPathComponent
            let project = HeadlessCodingProject(name: name, directoryPath: url.path)
            settings.addProject(project, for: agent)
        }
    }

    private func customPromptBinding(for project: HeadlessCodingProject, agent: HeadlessCodingAgent) -> Binding<String> {
        Binding(
            get: {
                settings.project(id: project.id, for: agent)?.customPrompt ?? ""
            },
            set: { newValue in
                guard var updatedProject = settings.project(id: project.id, for: agent) else { return }
                let trimmed = newValue.trimmingCharacters(in: .whitespacesAndNewlines)
                updatedProject.customPrompt = trimmed.isEmpty ? nil : newValue
                settings.updateProject(updatedProject, for: agent)
            }
        )
    }

    private var promptTemplateVariables: [String] {
        ["{{meetingName}}", "{{transcriptDate}}"]
    }

    private func insertPromptVariable(_ placeholder: String, into project: HeadlessCodingProject, agent: HeadlessCodingAgent) {
        guard var updatedProject = settings.project(id: project.id, for: agent) else { return }

        let existingPrompt = updatedProject.customPrompt ?? ""
        if existingPrompt.isEmpty {
            updatedProject.customPrompt = placeholder
        } else if existingPrompt.hasSuffix(" ") || existingPrompt.hasSuffix("\n") {
            updatedProject.customPrompt = existingPrompt + placeholder
        } else {
            updatedProject.customPrompt = existingPrompt + " " + placeholder
        }

        settings.updateProject(updatedProject, for: agent)
    }

    private func chooseExecutablePath(for agent: HeadlessCodingAgent) {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.allowsMultipleSelection = false
        panel.treatsFilePackagesAsDirectories = false
        panel.message = "Select the \(agent.displayName) executable"

        let currentPath = settings.executablePathOverride(for: agent)
            ?? executableResolutions[agent]?.selectedPath
        if let currentPath {
            let url = URL(fileURLWithPath: currentPath)
            panel.directoryURL = url.deletingLastPathComponent()
            panel.nameFieldStringValue = url.lastPathComponent
        }

        if panel.runModal() == .OK, let url = panel.url {
            settings.setExecutablePathOverride(url.path, for: agent)
        }
    }

    private func refreshExecutableResolutions() {
        let overrides = Dictionary(
            uniqueKeysWithValues: HeadlessCodingAgent.allCases.map { agent in
                (agent, settings.executablePathOverride(for: agent))
            }
        )

        isRefreshingExecutableResolutions = true

        Task.detached(priority: .userInitiated) {
            let resolved = Dictionary(
                uniqueKeysWithValues: HeadlessCodingAgent.allCases.map { agent in
                    (
                        agent,
                        HeadlessCodingAgentRunner.resolveExecutablePath(
                            for: agent,
                            overridePath: overrides[agent] ?? nil
                        )
                    )
                }
            )

            await MainActor.run {
                self.executableResolutions = resolved
                self.isRefreshingExecutableResolutions = false
            }
        }
    }

    private func headlessCodingProjectRow(_ project: HeadlessCodingProject, agent: HeadlessCodingAgent) -> some View {
        let customPrompt = customPromptBinding(for: project, agent: agent)

        return VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "terminal")
                    .font(.system(size: 10))
                    .foregroundStyle(.white.opacity(0.4))
                    .frame(width: 16)

                VStack(alignment: .leading, spacing: 1) {
                    Text(project.name)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(.white.opacity(0.7))
                    Text(project.directoryPath)
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(.white.opacity(0.3))
                        .lineLimit(1)
                        .truncationMode(.middle)
                }

                Spacer()

                Button {
                    settings.removeProject(id: project.id, for: agent)
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 9))
                        .foregroundStyle(.white.opacity(0.3))
                }
                .buttonStyle(.plain)
            }

            VStack(alignment: .leading, spacing: 6) {
                Text("Custom Prompt")
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(.white.opacity(0.5))

                Text("Click a variable to insert it into this project's prompt. The transcript is always included automatically.")
                    .font(.system(size: 10))
                    .foregroundStyle(.white.opacity(0.28))

                LazyVGrid(
                    columns: [GridItem(.adaptive(minimum: 120), spacing: 8, alignment: .leading)],
                    alignment: .leading,
                    spacing: 8
                ) {
                    ForEach(promptTemplateVariables, id: \.self) { placeholder in
                        Button {
                            insertPromptVariable(placeholder, into: project, agent: agent)
                        } label: {
                            Text(placeholder)
                                .font(.system(size: 10, weight: .medium, design: .monospaced))
                                .foregroundStyle(.white.opacity(0.78))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 7)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .fill(Color.surfaceInput.opacity(0.9))
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }

                ZStack(alignment: .topLeading) {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(Color.surfaceInput)

                    if customPrompt.wrappedValue.isEmpty {
                        Text("Optional. Example: Take the transcript for {{meetingName}} from {{transcriptDate}} and update my notes.")
                            .font(.system(size: 11))
                            .foregroundStyle(.white.opacity(0.22))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 10)
                            .allowsHitTesting(false)
                    }

                    TextEditor(text: customPrompt)
                        .font(.system(size: 11))
                        .foregroundStyle(.white.opacity(0.78))
                        .scrollContentBackground(.hidden)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .frame(minHeight: 84)
                }
            }
        }
        .padding(.vertical, 4)
    }

    // MARK: - Send To Agent (from recording list)

    private func sendToAgentMenu(_ agent: HeadlessCodingAgent, for recording: Recording) -> some View {
        let isSending = isSending(recording.id, via: agent)
        let wasSent = recording.sentAt(for: agent) != nil

        return Menu {
            let projects = settings.projects(for: agent)

            if !projects.isEmpty {
                ForEach(projects) { project in
                    Button {
                        requestSend(agent: agent, recording: recording, directory: project.directoryPath, project: project)
                    } label: {
                        Label(project.name, systemImage: "folder")
                    }
                }
                Divider()
            }

            Button {
                let panel = NSOpenPanel()
                panel.canChooseDirectories = true
                panel.canChooseFiles = false
                panel.allowsMultipleSelection = false
                panel.message = agent.chooseDirectoryMessage
                if panel.runModal() == .OK, let url = panel.url {
                    requestSend(agent: agent, recording: recording, directory: url.path, project: nil)
                }
            } label: {
                Label("Choose Directory...", systemImage: "folder.badge.plus")
            }
        } label: {
            HStack(spacing: 0) {
                if isSending {
                    ProgressView()
                        .controlSize(.small)
                        .scaleEffect(0.6)
                } else {
                    agentIcon(agent, size: 12)
                }
            }
            .foregroundStyle(.white.opacity(0.8))
            .frame(width: 16, height: 16)
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(wasSent ? Color.brandCyan.opacity(0.15) : .white.opacity(0.06))
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isSending)
        .pointerCursor()
        .tooltip(
            isSending
                ? "Sending transcript to \(agent.displayName)…"
                : wasSent
                    ? "Already sent to \(recording.projectName(for: agent) ?? agent.displayName) — click to send to another project"
                    : "Send transcript to \(agent.displayName) — pick a saved project or choose a directory",
            alignment: .topTrailing
        )
    }

    private func agentIcon(_ agent: HeadlessCodingAgent, size: CGFloat) -> some View {
        Canvas { context, canvasSize in
            if let image = NSImage(named: agent.iconAssetName) {
                context.draw(Image(nsImage: image), in: CGRect(origin: .zero, size: canvasSize))
            }
        }
        .frame(width: size, height: size)
    }

    private func isSending(_ recordingID: UUID, via agent: HeadlessCodingAgent) -> Bool {
        sendingRecordingIDsByAgent[agent, default: []].contains(recordingID)
    }

    private func updateSendingState(_ isSending: Bool, recordingID: UUID, agent: HeadlessCodingAgent) {
        var ids = sendingRecordingIDsByAgent[agent, default: []]
        if isSending {
            ids.insert(recordingID)
        } else {
            ids.remove(recordingID)
        }
        sendingRecordingIDsByAgent[agent] = ids
    }

    private func requestSend(
        agent: HeadlessCodingAgent,
        recording: Recording,
        directory: String,
        project: HeadlessCodingProject?
    ) {
        extraPromptText = ""
        pendingSendRequest = PendingSendRequest(
            agent: agent,
            recording: recording,
            directory: directory,
            project: project
        )
    }

    private func extraPromptSheet(for request: PendingSendRequest) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                agentIcon(request.agent, size: 16)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Send to \(request.agent.displayName)")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(.white)
                    Text(request.targetName)
                        .font(.system(size: 11))
                        .foregroundStyle(.white.opacity(0.55))
                }
                Spacer()
            }

            VStack(alignment: .leading, spacing: 6) {
                Text("Extra context (optional)")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(.white.opacity(0.75))
                Text("Anything specific the agent should keep in mind for this transcript?")
                    .font(.system(size: 11))
                    .foregroundStyle(.white.opacity(0.45))

                TextEditor(text: $extraPromptText)
                    .font(.system(size: 12))
                    .scrollContentBackground(.hidden)
                    .padding(8)
                    .frame(minHeight: 120)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(Color.surfaceInput)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .stroke(Color.white.opacity(0.08), lineWidth: 1)
                    )
            }

            HStack {
                Spacer()
                Button("Cancel") {
                    pendingSendRequest = nil
                }
                .keyboardShortcut(.cancelAction)

                Button("Send") {
                    let extras = extraPromptText
                    let req = request
                    pendingSendRequest = nil
                    sendRecordingToAgent(
                        req.agent,
                        recording: req.recording,
                        directory: req.directory,
                        project: req.project,
                        extraInstructions: extras
                    )
                }
                .keyboardShortcut(.defaultAction)
            }
        }
        .padding(20)
        .frame(width: 440)
        .background(Color.surfaceBase)
    }

    private func sendRecordingToAgent(
        _ agent: HeadlessCodingAgent,
        recording: Recording,
        directory: String,
        project: HeadlessCodingProject? = nil,
        extraInstructions: String = ""
    ) {
        guard !isSending(recording.id, via: agent) else { return }
        updateSendingState(true, recordingID: recording.id, agent: agent)

        let prompt = model.buildHeadlessCodingPrompt(for: recording, project: project, extraInstructions: extraInstructions)

        let recordingId = recording.id
        let executablePathOverride = settings.executablePathOverride(for: agent)
        let projectName = project?.name ?? URL(fileURLWithPath: directory).lastPathComponent

        Task.detached(priority: .userInitiated) {
            HeadlessCodingAgentRunner.log(
                "Send to \(agent.displayName): directory=\(directory), prompt length=\(prompt.count)",
                agent: agent
            )
            let (success, output) = await HeadlessCodingAgentRunner.run(
                agent,
                prompt: prompt,
                directory: directory,
                executablePathOverride: executablePathOverride
            )

            await MainActor.run {
                if success {
                    self.model.saveHeadlessCodingResponse(output, projectName: projectName, for: recordingId, agent: agent)
                }
                self.updateSendingState(false, recordingID: recordingId, agent: agent)
            }
        }
    }

    // MARK: - Permissions

    private var permissionsContent: some View {
        VStack(alignment: .leading, spacing: 20) {
            HStack {
                Text("Permissions")
                    .font(.system(size: 22, weight: .bold))
                    .foregroundStyle(.white)
                Spacer()
                Button("Refresh") { model.refreshPermissions() }
                    .controlSize(.small)
                    .pointerCursor()
            }

            card {
                VStack(spacing: 0) {
                    // Microphone
                    HStack(spacing: 10) {
                        Circle()
                            .fill(model.permissionStatus.microphoneGranted ? Color.brandGreen : Color.brandYellow)
                            .frame(width: 8, height: 8)
                        VStack(alignment: .leading, spacing: 1) {
                            Text("Microphone")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(.white.opacity(0.9))
                            Text(microphoneDetail)
                                .font(.system(size: 11))
                                .foregroundStyle(.white.opacity(0.3))
                        }
                        Spacer()
                        if !model.permissionStatus.microphoneGranted {
                            Button("Enable") { model.requestMicrophonePermission() }
                                .controlSize(.small)
                                .pointerCursor()
                            Button("Settings") { model.openMicrophoneSettings() }
                                .controlSize(.small)
                                .pointerCursor()
                        }
                    }
                    .padding(.vertical, 4)

                    Divider().opacity(0.2).padding(.vertical, 4)

                    // Screen Recording
                    HStack(spacing: 10) {
                        Circle()
                            .fill(model.permissionStatus.screenRecordingGranted ? Color.brandGreen : Color.brandYellow)
                            .frame(width: 8, height: 8)
                        VStack(alignment: .leading, spacing: 1) {
                            Text("Screen Recording")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(.white.opacity(0.9))
                            Text(model.permissionStatus.screenRecordingGranted ? "Granted" : "Required for system audio capture")
                                .font(.system(size: 11))
                                .foregroundStyle(.white.opacity(0.3))
                        }
                        Spacer()
                        if !model.permissionStatus.screenRecordingGranted {
                            Button("Enable") { model.requestScreenRecordingPermission() }.controlSize(.small)
                            Button("Settings") { model.openScreenRecordingSettings() }.controlSize(.small)
                        }
                    }
                    .padding(.vertical, 4)

                }
            }
        }
    }

    private var microphoneDetail: String {
        switch model.permissionStatus.microphoneStatus {
        case .granted: "Granted"
        case .undetermined: "Click to allow"
        case .denied: "Denied -- open Settings"
        }
    }

    // MARK: - Keycap helpers

    /// Map key names to SF Symbol / glyph equivalents
    private static let keySymbols: [String: String] = [
        "Command": "\u{2318}",
        "Control": "\u{2303}",
        "Option": "\u{2325}",
        "Shift": "\u{21E7}",
        "Fn": "fn",
        "Return": "\u{21A9}",
        "Tab": "\u{21E5}",
        "Delete": "\u{232B}",
        "Escape": "\u{238B}",
        "Space": "\u{2423}",
        "Left Arrow": "\u{2190}",
        "Right Arrow": "\u{2192}",
        "Up Arrow": "\u{2191}",
        "Down Arrow": "\u{2193}",
        "ISO Section": "\u{00A7}",
    ]

    private func keycapRow(_ description: String) -> some View {
        let keys = description
            .split(separator: "+")
            .map { $0.trimmingCharacters(in: .whitespaces) }

        return HStack(spacing: 6) {
            ForEach(Array(keys.enumerated()), id: \.offset) { _, key in
                keycap(key)
            }
        }
    }

    private func keycap(_ key: String) -> some View {
        let display = Self.keySymbols[key] ?? key
        let isSymbol = Self.keySymbols[key] != nil && key != "Fn"

        return Text(display)
            .font(.system(
                size: isSymbol ? 14 : 11,
                weight: .medium,
                design: isSymbol ? .default : .rounded
            ))
            .foregroundStyle(.white.opacity(0.8))
            .frame(minWidth: 28, minHeight: 26)
            .padding(.horizontal, isSymbol ? 4 : 8)
            .background(
                ZStack {
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(Color.surfaceInput)
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(
                            LinearGradient(
                                colors: [.white.opacity(0.08), .clear],
                                startPoint: .top,
                                endPoint: .bottom
                            )
                        )
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .strokeBorder(.white.opacity(0.1), lineWidth: 0.5)
                }
            )
            .shadow(color: .black.opacity(0.4), radius: 1, y: 1)
    }

    // MARK: - Shared components

    private func card<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            content()
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(Color.surfaceCard)
        )
    }
}

// MARK: - Shimmer effect

private struct ShimmerModifier: ViewModifier {
    @State private var phase: CGFloat = 0

    func body(content: Content) -> some View {
        content
            .overlay(
                LinearGradient(
                    colors: [.clear, .white.opacity(0.08), .clear],
                    startPoint: .leading,
                    endPoint: .trailing
                )
                .offset(x: phase)
                .mask(content)
            )
            .onAppear {
                withAnimation(.linear(duration: 1.5).repeatForever(autoreverses: false)) {
                    phase = 400
                }
            }
    }
}

extension View {
    func shimmering() -> some View {
        modifier(ShimmerModifier())
    }

    /// Switches the macOS cursor to the pointing hand while hovered. Use on
    /// custom-styled buttons that don't get the cursor change for free.
    func pointerCursor() -> some View {
        onHover { hovering in
            if hovering {
                NSCursor.pointingHand.push()
            } else {
                NSCursor.pop()
            }
        }
    }

    /// Custom tooltip that bypasses SwiftUI's flaky native help on recent
    /// macOS versions. Appears 500ms after hover with a fade. Pass
    /// `.topTrailing` for buttons near the right window edge so the tooltip
    /// extends left, or `.topLeading` for buttons near the left edge.
    func tooltip(_ text: String, alignment: Alignment = .top) -> some View {
        modifier(HoverTooltipModifier(text: text, alignment: alignment))
    }
}

private struct HoverTooltipModifier: ViewModifier {
    let text: String
    let alignment: Alignment
    @State private var visible = false
    @State private var pendingTask: Task<Void, Never>?

    func body(content: Content) -> some View {
        content
            .onHover { hovering in
                pendingTask?.cancel()
                if hovering {
                    pendingTask = Task { @MainActor in
                        try? await Task.sleep(nanoseconds: 500_000_000)
                        if !Task.isCancelled {
                            visible = true
                        }
                    }
                } else {
                    visible = false
                }
            }
            .overlay(alignment: alignment) {
                if visible {
                    Text(text)
                        .font(.system(size: 11))
                        .foregroundStyle(.white)
                        .multilineTextAlignment(.center)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 5)
                        .frame(width: 240)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.black.opacity(0.92))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                                        .stroke(Color.white.opacity(0.15), lineWidth: 0.5)
                                )
                        )
                        .alignmentGuide(.top) { d in d[.bottom] + 6 }
                        .allowsHitTesting(false)
                        .transition(.opacity)
                }
            }
            .compositingGroup()
            .zIndex(visible ? 1000 : 0)
            .animation(.easeInOut(duration: 0.12), value: visible)
    }
}
