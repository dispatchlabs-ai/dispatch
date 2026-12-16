import PhotosUI
import QuickLook
import SwiftUI
import UniformTypeIdentifiers

private struct PauseTranscriptFollowingKey: EnvironmentKey {
  static let defaultValue: () -> Void = {}
}

extension EnvironmentValues {
  var pauseTranscriptFollowing: () -> Void {
    get { self[PauseTranscriptFollowingKey.self] }
    set { self[PauseTranscriptFollowingKey.self] = newValue }
  }
}

/// Adaptive layout posture derived from the live window geometry so the app transitions
/// smoothly across folded/unfolded and portrait/landscape iPhone Duo states without
/// losing the active conversation, streaming output, or draft.
enum DuoPosture: Equatable {
  case collapsedPortrait
  case collapsedLandscape
  case expandedPortrait
  case expandedLandscape

  static func resolve(size: CGSize, isAccessibilityType: Bool) -> Self {
    if isAccessibilityType && size.width < 700 { return .collapsedPortrait }
    if size.width < 560 { return .collapsedPortrait }
    if size.height < 520 { return .collapsedLandscape }
    if size.width >= 820 { return .expandedLandscape }
    return .expandedPortrait
  }

  var isSingleColumn: Bool { self == .collapsedPortrait }
  var isCompactHeight: Bool { self == .collapsedLandscape }
  var supportsThreePane: Bool { self == .expandedLandscape }

  var sidebarWidth: CGFloat {
    switch self {
    case .collapsedPortrait: return 0
    case .collapsedLandscape: return 238
    case .expandedPortrait: return 256
    case .expandedLandscape: return 340
    }
  }

  var inspectorWidth: CGFloat {
    switch self {
    case .collapsedPortrait: return 0
    case .collapsedLandscape: return 258
    case .expandedPortrait: return 284
    case .expandedLandscape: return 296
    }
  }
}

struct DispatchHomeView: View {
  @StateObject private var client = DispatchClient()
  @StateObject private var voice = VoiceDictation()
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @AppStorage("dispatch-appearance") private var appearanceRaw = DispatchAppearance.system.rawValue

  @State private var selectedId: String?
  @State private var selectedSchedule: DispatchSchedule?
  @State private var selectedProject: String?
  @State private var selectedOutcome: UUID?
  @State private var viewingProjectChat = false
  @State private var projectEditor: TrackedOutcome?
  @State private var namingProject = false
  @State private var projectName = ""
  @State private var previousName: String?
  @State private var projectError: String?
  @State private var returnPoints: [(chat: String, anchor: String, pair: DispatchComparison?)] = []
  @State private var focus: (chat: String, anchor: String)?
  @State private var sidebarTab: SidebarTab = .chats
  @State private var userPickedTab = false
  @State private var agentFilter: String?
  @State private var statusFilter: SidebarStatusFilter = .all
  @State private var search = ""
  @State private var expandedParents: Set<String> = []
  @State private var showSidebar = true
  @State private var showInspector = false
  @State private var inspectorTab: InspectorTab = .tools
  @State private var focusedToolId: String?
  @State private var settings = false
  @State private var showRecap = false
  @State private var comparePicker = false
  @State private var comparisonError: String?
  @State private var voicePicker = false
  @State private var comparison: DispatchComparison?
  @State private var inspectorPreview: URL?

  private var appearance: DispatchAppearance {
    DispatchAppearance(rawValue: appearanceRaw) ?? .system
  }

  var body: some View {
    GeometryReader { geometry in
      // Include safe-area insets (notably the software keyboard inset) so presenting the
      // keyboard never shrinks the resolved window height into Compact Landscape and tears
      // down the focused composer TextField.
      let windowBoundsSize = CGSize(
        width: geometry.size.width + geometry.safeAreaInsets.leading
          + geometry.safeAreaInsets.trailing,
        height: geometry.size.height + geometry.safeAreaInsets.top
          + geometry.safeAreaInsets.bottom
      )
      let posture = DuoPosture.resolve(
        size: windowBoundsSize, isAccessibilityType: dynamicTypeSize.isAccessibilitySize)
      VStack(spacing: 0) {
        if let call = client.call, selectedId != call.id || comparison != nil {
          LiveVoiceBar(client: client, call: call) {
            comparison = nil
            showInspector = false
            search = ""
            agentFilter = nil
            statusFilter = .all
            selectChat(call.id)
          }
          .frame(maxWidth: 620)
          .padding(.horizontal, 10)
        }
        if client.origin.isEmpty {
          DispatchOnboardingView(onConnect: { settings = true })
        } else if let comparison {
          DispatchComparisonView(client: client, pair: comparison, wide: !posture.isSingleColumn,
            onOpenMessage: openMessage) {
            self.comparison = nil
          }
        } else {
          content(for: posture)
        }
      }
      .frame(width: geometry.size.width, height: geometry.size.height)
      .onChange(of: sidebarTab) { _, tab in
        if tab != .schedules { selectedSchedule = nil }
        if tab == .projects {
          showInspector = false
          selectedId = nil
          showSidebar = true
          if posture.isSingleColumn {
            selectedProject = nil
            selectedOutcome = nil
          } else {
            selectedProject = currentProject(posture)?.id
          }
        } else {
          viewingProjectChat = false
        }
      }
      .onChange(of: client.account) { _, _ in
        selectedSchedule = nil
        selectedProject = nil
        selectedOutcome = nil
        viewingProjectChat = false
        projectEditor = nil
        namingProject = false
        voice.cancel()
        showRecap = false
        comparison = nil
        selectedId = nil
        sidebarTab = .chats
        showSidebar = true
        userPickedTab = false
        search = ""
        agentFilter = nil
        statusFilter = .all
        expandedParents.removeAll()
        showInspector = false
        openInitialChat(posture)
      }
      .onChange(of: posture.isSingleColumn, initial: true) { _, single in
        if sidebarTab == .projects && !single { selectedProject = currentProject(posture)?.id }
        openInitialChat(posture)
      }
      .onChange(of: client.chats) { _, _ in
        openInitialChat(posture)
        if sidebarTab == .archive, let selectedId, client.chatsById[selectedId]?.isActive == true {
          revealInSidebar(selectedId)
        }
      }
    }
    .preferredColorScheme(appearance.colorScheme)
    .onChange(of: scenePhase, initial: true) { _, phase in
      if phase == .background && voice.isActive { voice.stop() }
      client.setActive(phase == .active)
    }
    .onChange(of: voice.chatId) { _, id in client.dictating = id }
    .onChange(of: comparison) { _, pair in
      if pair != nil { voice.stop() }
      client.select(pair?.firstChat ?? selectedId, alongside: pair?.secondChat)
    }
    .onChange(of: selectedId) { _, next in
      if next == nil || focus?.chat != next {
        returnPoints.removeAll()
        focus = nil
      }
      if voice.isActive { voice.stop() }
      if comparison == nil { client.select(next) }
      if let next, !viewingProjectChat { revealInSidebar(next) }
      focusedToolId = nil
    }
    .sheet(item: $projectEditor) { item in
      OutcomeEditor(client: client, item: item, onSave: { saved in
        selectedProject = saved.project
        selectedOutcome = saved.id
      })
    }
    .alert(previousName == nil ? "New project" : "Rename project", isPresented: $namingProject) {
      TextField("Project name", text: $projectName)
      Button("Cancel", role: .cancel) {}
      Button(previousName == nil ? "Create" : "Save") { saveProject() }
        .disabled(projectName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }
    .alert("Couldn’t save project", isPresented: Binding(
      get: { projectError != nil }, set: { if !$0 { projectError = nil } }
    )) { Button("OK", role: .cancel) {} } message: { Text(projectError ?? "") }
    .sheet(isPresented: $showRecap) {
      DailyRecapView(client: client) { id in
        showRecap = false
        showInspector = false
        search = ""
        agentFilter = nil
        statusFilter = .all
        selectChat(id)
      }
    }
    .sheet(isPresented: $settings) {
      DispatchSettingsView(client: client, appearanceRaw: $appearanceRaw)
    }
    .sheet(isPresented: $voicePicker) {
      DispatchAgentPicker(client: client, mode: .voice { id in
        showInspector = false
        selectChat(id)
        client.startVoice(id)
        voicePicker = false
      })
    }
    .sheet(isPresented: $comparePicker) {
      DispatchAgentPicker(client: client, mode: .compare { pair in
        comparison = pair
        comparePicker = false
      })
    }
    .alert("Couldn’t open comparison", isPresented: Binding(
      get: { comparisonError != nil }, set: { if !$0 { comparisonError = nil } }
    )) {
      Button("OK", role: .cancel) {}
    } message: {
      Text(comparisonError ?? "")
    }
    .quickLookPreview($inspectorPreview)
  }

  @ViewBuilder
  private func content(for posture: DuoPosture) -> some View {
    if posture.isSingleColumn {
      NavigationStack {
        if sidebarTab == .projects, !viewingProjectChat, let project = currentProject(posture) {
          projectPane(project, posture: posture)
        } else if let selectedSchedule {
          schedulePane(selectedSchedule)
        } else if let id = selectedId {
          conversationPane(id: id, posture: posture)
        } else {
          sidebarPane(posture: posture)
        }
      }
      .sheet(isPresented: $showInspector) {
        if let id = selectedId {
          inspectorPane(id: id)
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
      }
    } else {
      let inspectorVisible = showInspector && selectedId != nil
      let sidebarVisible =
        posture.supportsThreePane
        ? showSidebar
        : (showSidebar && !inspectorVisible)

      HStack(spacing: 0) {
        if sidebarVisible {
          NavigationStack {
            sidebarPane(posture: posture)
          }
          .frame(width: posture.supportsThreePane && inspectorVisible ? 252 : posture.sidebarWidth)
          Divider()
        }

        NavigationStack {
          if sidebarTab == .projects, !viewingProjectChat {
            if let project = currentProject(posture) {
              projectPane(project, posture: posture)
            } else {
              ContentUnavailableView("Projects", systemImage: "folder",
                description: Text("Use + to create a project."))
            }
          } else if let selectedSchedule {
            schedulePane(selectedSchedule)
          } else if let id = selectedId {
            conversationPane(id: id, posture: posture)
          } else {
            DispatchOverviewPane(
              client: client,
              posture: posture,
              showSidebarToggle: !sidebarVisible,
              onToggleSidebar: { withAnimation(.easeInOut(duration: 0.2)) { showSidebar = true } },
              onSelectChat: { selectChat($0) },
              onStartAgent: { agentId in
                Task {
                  do {
                    let id = try await client.create(agent: agentId)
                    selectChat(id)
                  } catch { client.error = error.localizedDescription }
                }
              }
            )
          }
        }
        .frame(maxWidth: .infinity)

        if inspectorVisible, let id = selectedId {
          Divider()
          inspectorPane(id: id)
            .frame(width: posture.inspectorWidth)
            .transition(.move(edge: .trailing))
        }
      }
    }
  }

  private func currentProject(_ posture: DuoPosture) -> ConversationProject? {
    let projects = client.work.projects
    return projects.first { $0.id == selectedProject } ?? (posture.isSingleColumn ? nil : projects.first)
  }

  private func chooseProject(_ name: String?) {
    selectedId = nil
    viewingProjectChat = false
    showInspector = false
    selectedOutcome = nil
    selectedProject = name
  }

  private func nameProject(_ previous: String? = nil) {
    previousName = previous
    projectName = previous ?? ""
    namingProject = true
  }

  private func saveProject() {
    let name = projectName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard client.saveProject(name, replacing: previousName) else {
      projectError = client.error
      return
    }
    search = ""
    chooseProject(name)
  }

  private func projectPane(_ project: ConversationProject, posture: DuoPosture) -> some View {
    ProjectPage(client: client, project: project, selection: $selectedOutcome,
      singleColumn: posture.isSingleColumn, back: { chooseProject(nil) },
      open: { id in
        selectedProject = project.id
        viewingProjectChat = true
        selectedId = id
      }, rename: { nameProject(project.id) }, edit: { projectEditor = $0 })
      .id(project.id)
  }

  private func schedulePane(_ schedule: DispatchSchedule) -> some View {
    SchedulesView(client: client, presentation: .detail(schedule), chats: client.chatsById,
      open: selectChat, signIn: { settings = true })
      .id(schedule.key)
      .id(client.connectionID)
      .navigationTitle("Schedule")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) {
          Button("Schedules", systemImage: "chevron.left") { selectedSchedule = nil }
        }
      }
  }

  private func sidebarPane(posture: DuoPosture) -> some View {
    DispatchSidebarView(
      client: client,
      selectedId: selectedId,
      tab: $sidebarTab,
      userPickedTab: $userPickedTab,
      agentFilter: $agentFilter,
      statusFilter: $statusFilter,
      search: $search,
      expandedParents: $expandedParents,
      compact: posture.isCompactHeight,
      highlightSelection: !posture.isSingleColumn,
      onSelect: { selectChat($0) },
      onSchedule: { schedule in
        showInspector = false
        selectedId = nil
        selectedSchedule = schedule
      },
      onRecap: { showRecap = true },
      onOverview: {
        selectedSchedule = nil
        if sidebarTab == .projects { sidebarTab = .chats }
        userPickedTab = true
        showInspector = false
        selectedId = nil
      },
      onNewChat: {
        guard let key = client.beginChatDraft() else { return }
        sidebarTab = .chats
        showSidebar = true
        search = ""
        showInspector = false
        selectedId = key
      },
      onCompare: { comparePicker = true },
      onOpenComparison: { pair in
        Task {
          do { comparison = try await client.openComparison(pair) }
          catch { comparisonError = error.localizedDescription }
        }
      },
      onNewVoice: client.call == nil && !voice.isActive ? { voicePicker = true } : nil,
      onSettings: { settings = true },
      selectedProject: sidebarTab == .projects ? currentProject(posture)?.id : nil,
      onProject: { chooseProject($0) },
      onNewProject: { nameProject() }
    )
  }

  private func conversationPane(id: String, posture: DuoPosture) -> some View {
    DispatchConversationView(
      client: client,
      voice: voice,
      id: id,
      posture: posture,
      sidebarShown: showSidebar && (posture.supportsThreePane || !showInspector),
      inspectorShown: showInspector,
      messageAnchor: focus?.chat == id ? focus?.anchor : nil,
      canGoBack: viewingProjectChat || !returnPoints.isEmpty,
      onBack: {
        showInspector = false
        if viewingProjectChat && returnPoints.isEmpty {
          viewingProjectChat = false
          showSidebar = true
          selectedId = nil
          return
        }
        let previous = returnPoints.popLast()
        focus = previous.map { ($0.chat, $0.anchor) }
        selectedId = previous?.chat
        comparison = previous?.pair
      },
      onOpenMessage: { destination, anchor in
        guard selectedId == id else { return }
        openMessage(from: id, to: destination, anchor: anchor)
      },
      onToggleSidebar: {
        withAnimation(.easeInOut(duration: 0.2)) {
          if !posture.supportsThreePane && showInspector {
            showInspector = false
            showSidebar = true
          } else {
            showSidebar.toggle()
          }
        }
      },
      onToggleInspector: {
        withAnimation(.easeInOut(duration: 0.2)) {
          showInspector.toggle()
        }
      },
      onInspectTool: { tool in
        focusedToolId = tool.id
        inspectorTab = .tools
        withAnimation(.easeInOut(duration: 0.2)) { showInspector = true }
      },
      onSelectChat: { next in
        guard selectedId == id, comparison == nil else { return }
        if viewingProjectChat, let name = selectedProject, let chat = client.chatsById[next],
          client.work.projectLinks?[name]?.contains(ConversationRef(chat)) == true {
          selectedId = next
        } else {
          selectChat(next)
        }
      },
      signIn: { settings = true }
    )
  }

  private func inspectorPane(id: String) -> some View {
    let artifacts = client.snapshot(id).map {
      MarkdownArtifacts($0, client: client, preview: $inspectorPreview)
    }
    return DispatchInspectorView(
      client: client,
      chatId: id,
      tab: $inspectorTab,
      focusedToolId: $focusedToolId,
      onSelectChat: { selectChat($0) },
      onOpenAttachment: { file in
        if let data = Data(base64Encoded: file.data) {
          inspectorPreview = try? DispatchClient.previewFile(data, name: file.name)
        }
      },
      onOpenArtifact: { artifacts?.open($0) },
      onClose: {
        withAnimation(.easeInOut(duration: 0.2)) { showInspector = false }
      }
    )
    .environment(\.markdownArtifacts, artifacts)
  }

  private func openInitialChat(_ posture: DuoPosture) {
    guard selectedSchedule == nil, selectedId == nil, comparison == nil, !userPickedTab, search.isEmpty,
      agentFilter == nil, statusFilter == .all else { return }
    if !posture.isSingleColumn, let pending = client.pendingCreation, pending == client.newChat {
      selectedId = pending.key
      return
    }
    guard !client.chats.isEmpty else { return }
    let tabs = client.sidebarLayout(client.chatsById).tabs
    let chats = client.chats.filter {
      $0.parentId == nil && tabs[$0.id] == .chats
    }
    sidebarTab = chats.isEmpty && client.chats.contains { $0.parentId == nil && tabs[$0.id] == .runs }
      ? .runs : .chats
    if !posture.isSingleColumn,
      let newest = chats.filter({ $0.addressable != false }).min(by: DispatchClient.newestFirst)
    {
      selectChat(newest.id)
    }
  }

  private func openMessage(from origin: String, to destination: String, anchor: String) {
    guard client.chats.contains(where: { $0.id == destination }) else { return }
    if returnPoints.last?.chat == destination, comparison == nil {
      comparison = returnPoints.removeLast().pair
    } else {
      returnPoints.append((origin, anchor, comparison))
      comparison = nil
    }
    selectedSchedule = nil
    showInspector = false
    focus = (destination, anchor)
    selectedId = destination
  }

  private func selectChat(_ id: String) {
    if sidebarTab == .projects {
      viewingProjectChat = false
      sidebarTab = .chats
      search = ""
    }
    selectedSchedule = nil
    focus = nil
    returnPoints.removeAll()
    selectedId = id
    revealInSidebar(id)
  }

  private func revealInSidebar(_ id: String) {
    let byId = client.chatsById
    guard let chat = byId[id] else { return }
    let targetTab = client.tab(for: chat)
    if sidebarTab != targetTab { sidebarTab = targetTab }
    for ancestor in client.ancestors(of: id) {
      expandedParents.insert(ancestor)
    }
  }
}

private struct DispatchOnboardingView: View {
  let onConnect: () -> Void
  var body: some View {
    NavigationStack {
      VStack(spacing: 20) {
        Spacer()
        Image(systemName: "bubble.left.and.bubble.right.fill")
          .font(.system(size: 52))
          .foregroundStyle(.tint)
        VStack(spacing: 8) {
          Text("Dispatch")
            .font(.largeTitle.bold())
          Text("Connect to your Dispatch Web installation to interact with your agents and review their runs.")
            .font(.body)
            .foregroundStyle(.secondary)
            .multilineTextAlignment(.center)
            .frame(maxWidth: 360)
        }
        Button("Connect to Dispatch", action: onConnect)
          .buttonStyle(.borderedProminent)
          .controlSize(.large)
          .accessibilityIdentifier("dispatch-onboarding-connect")
        Spacer()
      }
      .padding(24)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .background(Color(.systemGroupedBackground))
    }
  }
}

/// Overview shown in the detail column on wide Duo postures when no conversation is selected.
private struct DispatchOverviewPane: View {
  @ObservedObject var client: DispatchClient
  let posture: DuoPosture
  let showSidebarToggle: Bool
  let onToggleSidebar: () -> Void
  let onSelectChat: (String) -> Void
  let onStartAgent: (String) -> Void

  private var activeChats: [DispatchChat] {
    client.chats.filter(\.isActive).sorted(by: DispatchClient.newestFirst)
  }
  private var unreviewedRuns: [DispatchChat] {
    let tabs = client.sidebarLayout(client.chatsById).tabs
    return client.chats
      .filter { tabs[$0.id] == .runs && client.needsReview($0) }
      .sorted(by: DispatchClient.newestFirst)
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        HStack(spacing: 12) {
          metricTile(
            title: "Active",
            value: "\(activeChats.count)",
            icon: "bolt.circle.fill",
            color: activeChats.isEmpty ? .secondary : .green)
          metricTile(
            title: "To review",
            value: "\(unreviewedRuns.count)",
            icon: "tray.full.fill",
            color: unreviewedRuns.isEmpty ? .secondary : Color.accentColor)
          metricTile(
            title: "Agents",
            value: "\(client.agents.count)",
            icon: "person.2.fill",
            color: .indigo)
        }

        if let firstUnreviewed = unreviewedRuns.first {
          VStack(alignment: .leading, spacing: 10) {
            HStack {
              Text("Ready for review").font(.headline)
              Spacer()
              Button("Review next") { onSelectChat(firstUnreviewed.id) }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
            }
            ForEach(unreviewedRuns.prefix(4)) { run in
              Button {
                onSelectChat(run.id)
              } label: {
                HStack(spacing: 10) {
                  DispatchAvatarView(client: client, identity: run.agent, size: 30)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(run.displayTitle).font(DispatchStyle.title).lineLimit(1)
                    HStack(spacing: 4) {
                      if run.transport == "schedule" || run.origin?.schedule != nil {
                        Image(systemName: "calendar.badge.clock").font(.caption2)
                      }
                      Text("\(run.agentDisplayName) · \(DispatchDates.shortLabel(for: run.createdAt))")
                    }
                    .font(.caption)
                    .foregroundStyle(.secondary)
                  }
                  Spacer()
                  Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                }
                .padding(11)
                .dispatchSurface()
              }
              .buttonStyle(.plain)
            }
          }
        }

        if !activeChats.isEmpty {
          VStack(alignment: .leading, spacing: 10) {
            Text("Working now").font(.headline)
            ForEach(activeChats.prefix(4)) { chat in
              Button {
                onSelectChat(chat.id)
              } label: {
                HStack(spacing: 10) {
                  DispatchAvatarView(client: client, identity: chat.agent, size: 30)
                  ConversationTitle(title: chat.displayTitle, agent: chat.agentDisplayName,
                    activity: chat.activity)
                  ProgressView().controlSize(.small)
                }
                .padding(11)
                .dispatchSurface()
              }
              .buttonStyle(.plain)
            }
          }
        }

        if !client.creatableAgents.isEmpty {
          VStack(alignment: .leading, spacing: 10) {
            Text("Start a conversation").font(.headline)
            LazyVGrid(
              columns: [GridItem(.adaptive(minimum: posture.isCompactHeight ? 180 : 210), spacing: 10)],
              spacing: 10
            ) {
              ForEach(client.creatableAgents) { agent in
                Button {
                  onStartAgent(agent.id)
                } label: {
                  HStack(alignment: .top, spacing: 10) {
                    DispatchAvatarView(client: client, identity: agent.id, size: 34)
                    VStack(alignment: .leading, spacing: 4) {
                      Text(agent.displayName).font(DispatchStyle.title).lineLimit(1)
                      if let model = agent.model?.badgeText {
                        Text(model)
                          .font(.system(.caption2, design: .monospaced))
                          .foregroundStyle(.secondary)
                          .lineLimit(1)
                      }
                      if !agent.description.isEmpty {
                        Text(agent.description).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                      }
                    }
                    Spacer(minLength: 0)
                  }
                  .padding(12)
                  .frame(maxWidth: .infinity, alignment: .leading)
                  .dispatchSurface()
                }
                .buttonStyle(.plain)
                .disabled(!client.connected || client.creating)
              }
            }
          }
        }
      }
      .frame(maxWidth: 720, alignment: .leading)
      .padding(posture.isCompactHeight ? 14 : 22)
      .frame(maxWidth: .infinity)
    }
    .navigationTitle("Overview")
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      if showSidebarToggle {
        ToolbarItem(placement: .topBarLeading) {
          Button("Show sidebar", systemImage: "sidebar.left", action: onToggleSidebar)
        }
      }
    }
  }

  private func metricTile(title: String, value: String, icon: String, color: Color) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 5) {
        Image(systemName: icon).foregroundStyle(color).font(.caption)
        Text(title).font(.caption).foregroundStyle(.secondary).lineLimit(1)
      }
      Text(value).font(.title3.weight(.bold)).monospacedDigit()
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(12)
    .dispatchSurface()
  }
}

struct DispatchConnectionStatus: View {
  @ObservedObject var client: DispatchClient
  let signIn: () -> Void
  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      if client.connecting {
        ProgressView("Connecting…")
      } else {
        Label(
          client.needsSignIn ? "Sign in to Dispatch" : "Offline",
          systemImage: "wifi.exclamationmark"
        ).font(.subheadline.weight(.medium))
        Text("Saved conversations and drafts are available. Work continues on the server.").font(
          .caption
        ).foregroundStyle(.secondary)
        Button(client.needsSignIn ? "Sign in" : "Reconnect") {
          client.needsSignIn ? signIn() : client.reconnect()
        }
      }
      if !client.error.isEmpty {
        Text(client.error).font(.caption).foregroundStyle(.secondary).textSelection(.enabled)
      }
    }.padding(.vertical, 8)
  }
}

private struct DispatchSettingsView: View {
  @ObservedObject var client: DispatchClient
  @Binding var appearanceRaw: String
  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var scenePhase
  @State private var address = ""
  @State private var username = ""
  @State private var password = ""
  @State private var working = false
  @State private var problem = ""
  @State private var pendingLocalNetworkRetry = false

  private func attemptConnect(isAutoRetry: Bool = false) {
    guard !working else { return }
    working = true
    problem = ""
    if isAutoRetry { pendingLocalNetworkRetry = false }
    Task {
      do {
        try await client.connect(to: address, username: username, password: password)
        password = ""
        pendingLocalNetworkRetry = false
        dismiss()
      } catch {
        if let urlError = error as? URLError, urlError.code == .notConnectedToInternet {
          pendingLocalNetworkRetry = !isAutoRetry
          problem =
            "Could not reach server. If iOS prompted for Local Network access, tap Allow and try Connect again."
        } else {
          pendingLocalNetworkRetry = false
          problem = error.localizedDescription
        }
      }
      working = false
    }
  }

  var body: some View {
    NavigationStack {
      Form {
        Section {
          TextField("https://chat.example.com", text: $address)
            .textContentType(.URL).keyboardType(.URL).textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .accessibilityIdentifier("dispatch-address")
          TextField("Username", text: $username).textContentType(.username)
            .textInputAutocapitalization(.never).autocorrectionDisabled()
            .accessibilityIdentifier("dispatch-username")
          SecureField("Password", text: $password).textContentType(.password)
            .accessibilityIdentifier("dispatch-password")
          Button {
            attemptConnect()
          } label: {
            if working {
              ProgressView("Connecting…").frame(maxWidth: .infinity)
            } else {
              Text("Connect to Dispatch").fontWeight(.semibold).frame(maxWidth: .infinity)
            }
          }
          .disabled(
            working || address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
              || !client.sending.isEmpty || client.creating
          )
          .accessibilityIdentifier("dispatch-connect")
        } header: {
          Text("Dispatch Web connection")
        } footer: {
          Text("Sign in with the account you use for Dispatch Web.")
        }

        if !problem.isEmpty {
          Text(problem).foregroundStyle(.red).textSelection(.enabled)
        }

        Section("Appearance") {
          Picker("Theme", selection: $appearanceRaw) {
            ForEach(DispatchAppearance.allCases) { option in
              Text(option.title).tag(option.rawValue)
            }
          }
          .pickerStyle(.segmented)
          #if DEBUG
          NavigationLink("Components") { ComponentGallery() }
          #endif
        }

        if !client.origin.isEmpty {
          Section("Connection") {
            LabeledContent("Server", value: client.displayName)
            if let name = client.currentUser?.name ?? client.currentUser?.handle {
              LabeledContent("Account", value: name)
            }
            LabeledContent("Agents", value: "\(client.agents.count)")
            LabeledContent("Status", value: client.connected ? "Connected" : "Disconnected")
            Button("Sign out", role: .destructive) {
              Task {
                do {
                  try await client.signOut()
                  dismiss()
                } catch { problem = error.localizedDescription }
              }
            }.disabled(working || !client.sending.isEmpty || client.creating)
          }
        }
      }
      .navigationTitle("Settings").navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
    }
    .onAppear {
      address = client.origin
      username = client.account?.username ?? ""
    }
    .onChange(of: scenePhase) { previous, next in
      if previous != .active && next == .active && pendingLocalNetworkRetry
        && !address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      {
        attemptConnect(isAutoRetry: true)
      }
    }
  }
}

private struct DispatchAgentPicker: View {
  @ObservedObject var client: DispatchClient
  enum Mode {
    case voice((String) -> Void)
    case compare((DispatchComparison) -> Void)
  }
  let mode: Mode
  @State private var first: String?
  private var forVoice: Bool {
    if case .voice = mode { return true }
    return false
  }
  @Environment(\.dismiss) private var dismiss
  @State private var search = ""
  @State private var problem = ""

  var body: some View {
    NavigationStack {
      List {
        if !problem.isEmpty { Text(problem).foregroundStyle(.red) }
        if forVoice {
          Text("GPT-Live audio is metered. Calls stay live in the background.")
            .foregroundStyle(.secondary)
        } else {
          Text(first.map { "Compare " + DispatchNames.agentName($0) + " with…" } ?? "Choose the first agent")
            .foregroundStyle(.secondary)
        }
        ForEach(
          client.creatableAgents.filter {
            search.isEmpty || $0.id.localizedCaseInsensitiveContains(search)
              || $0.displayName.localizedCaseInsensitiveContains(search)
              || $0.description.localizedCaseInsensitiveContains(search)
          }
        ) { agent in
          Button {
            Task {
              do {
                switch mode {
                case .voice(let start):
                  start(try await client.create(agent: agent.id))
                case .compare(let open):
                  if let first {
                    open(try await client.newComparison(first, agent.id))
                  } else {
                    first = agent.id
                    search = ""
                  }
                }
              } catch { problem = error.localizedDescription }
            }
          } label: {
            HStack(alignment: .top, spacing: 12) {
              DispatchAvatarView(client: client, identity: agent.id, size: 36)
              VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                  Text(agent.displayName).font(.headline).foregroundStyle(.primary)
                  if let install = agent.installation {
                    Text(install).font(.caption).foregroundStyle(.secondary)
                  }
                }
                if let model = agent.model?.badgeText {
                  Text(model)
                    .font(.system(.caption2, design: .monospaced))
                    .foregroundStyle(.secondary)
                }
                if !agent.description.isEmpty {
                  Text(agent.description)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(3)
                }
              }
              Spacer(minLength: 4)
              Image(systemName: "chevron.right")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.tertiary)
                .padding(.top, 4)
            }
            .padding(.vertical, 4)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .disabled(client.creating || first == agent.id)
          .accessibilityIdentifier("dispatch-agent-\(agent.id)")
        }
        if client.creating { ProgressView("Opening conversation…") }
      }
      .searchable(text: $search, prompt: "Find an agent")
      .navigationTitle(forVoice ? "New voice chat" : "Compare agents").navigationBarTitleDisplayMode(.inline)
      .interactiveDismissDisabled(client.creating)
      .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(client.creating) } }
    }
  }
}

struct ResumeChatCreation: View {
  @ObservedObject var client: DispatchClient
  let creation: DispatchCreation
  let onSelect: (String) -> Void

  var body: some View {
    Button("Finish opening chat with \(DispatchNames.agentName(creation.agent))",
           systemImage: "arrow.clockwise") {
      Task {
        do { onSelect(try await client.create(agent: creation.agent, retry: creation)) }
        catch { client.error = error.localizedDescription }
      }
    }
    .disabled(client.creating || !client.connected)
  }
}

private struct DispatchConversationView: View {
  @ObservedObject var client: DispatchClient
  @ObservedObject var voice: VoiceDictation
  let id: String
  let posture: DuoPosture
  let sidebarShown: Bool
  let inspectorShown: Bool
  let messageAnchor: String?
  let canGoBack: Bool
  let onBack: () -> Void
  let onOpenMessage: (String, String) -> Void
  let onToggleSidebar: () -> Void
  let onToggleInspector: () -> Void
  let onInspectTool: (DispatchTool) -> Void
  let onSelectChat: (String) -> Void
  let signIn: () -> Void

  @State private var editingOutcome: TrackedOutcome?
  @State private var revision: ConversationProject?
  @State private var accepting: String?
  @State private var confirmDiscard = false
  @State private var forkError: String?
  private var fork: ConversationFork? { client.fork(for: id) }
  private var liveChat: String? { client.call?.id }
  @State private var followLatest = true
  @State private var readerScrolling = false
  @State private var positionedChatId: String?
  @State private var files = false
  @State private var photos = false
  @State private var photoSelection: [PhotosPickerItem] = []
  @State private var preparing = false
  @State private var expanded = false
  @State private var preview: URL?
  @State private var stopAppeared = Date.distantPast
  @FocusState private var typing: Bool

  private var newChat: DispatchCreation? { client.chatDraft(for: id) }
  private var projectDraft: ProjectDraft? { client.projectDraft(for: id) }
  private var draftAgents: [DispatchAgent] {
    projectDraft == nil ? client.creatableAgents : client.projectAgents
  }
  private var recipient: DispatchAgent? {
    guard let newChat else { return nil }
    return draftAgents.first { $0.id == newChat.agent }
  }
  private var transcribingSend: Bool { voice.submitting(to: id) }
  private var openingDraft: Bool { client.creating && client.pendingCreation?.key == id }
  private var movingDraft: Bool { openingDraft || (client.sending.contains(id) && client.pending(id) != nil) }
  private var draftLocked: Bool { client.pending(id) != nil || client.pendingCreation?.key == id }
  private var acceptsAttachments: Bool {
    (recipient?.capabilities ?? chat?.capabilities)?.attachments != false
  }
  private var snapshot: DispatchSnapshot? { client.snapshot(id) }
  private var chat: DispatchChat? { snapshot?.chat ?? client.chats.first { $0.id == id } }
  // Decisions can change independently of the selected transcript.
  private var listedChat: DispatchChat? { client.chats.first { $0.id == id } }
  private var questions: [DispatchQuestion] { listedChat?.questions ?? [] }
  private var conversationTitle: String {
    // A generated title can arrive through the sidebar after the last message.
    if let listed = listedChat, listed.nativeTitle != nil {
      return listed.displayTitle
    }
    return chat?.displayTitle ?? "Conversation"
  }
  private var parentChat: DispatchChat? { chat.flatMap { client.parent(of: $0) } }
  private var childWorkers: [DispatchChat] { client.workers(of: id) }
  private var draft: DispatchDraft { client.draft(id) }
  private var text: Binding<String> {
    Binding(
      get: { movingDraft ? "" : draft.text },
      set: {
        var d = draft
        d.text = $0
        client.updateDraft(id, d)
      })
  }
  private var busy: Bool { snapshot?.isBusy == true }
  private var showStop: Bool { busy && draft.isEmpty && client.pending(id) == nil }
  private var readOnly: Bool {
    snapshot?.readOnly != nil || snapshot?.readOnlyReason != nil || chat?.addressable == false
  }
  private var canSend: Bool { !draft.isEmpty && !voice.isActive && canSubmit }
  private var canSubmit: Bool {
    guard client.connected, !readOnly, !draftLocked,
      !client.sending.contains(id), !preparing else { return false }
    if draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      (fork?.history != nil || draft.attachments.contains(where: \.isRecording)) { return false }
    guard newChat != nil else { return true }
    if let projectDraft, projectDraft.context == nil { return false }
    return recipient != nil && !client.creating && client.pendingCreation == nil
      && ((draft.attachments.isEmpty && fork == nil) || acceptsAttachments)
  }
  /// For completed runs whose final reply is a long report, land at the start of the
  /// final report so the headline is immediately readable; otherwise anchor at bottom.
  private func initialScrollTarget(for snap: DispatchSnapshot, items: [ConversationItem]) -> (
    id: String, anchor: UnitPoint, follow: Bool
  ) {
    if !questions.isEmpty { return ("questions", .top, true) }
    if !snap.isBusy,
      client.tab(for: snap.chat) == .runs,
      let lastReport = items.last(where: { item in
        if case .message(let msg, _) = item {
          return !msg.isUser && !msg.isRuntime && msg.background != true && msg.text.count > 600
        }
        return false
      })
    {
      return (lastReport.id, .top, false)
    }
    return ("__bottom__", .bottom, true)
  }

  var body: some View {
    ScrollViewReader { proxy in
      let snap = snapshot
      let items = snap.map(ConversationItem.build) ?? []
      let linkedTarget = messageAnchor.flatMap { target in
        items.contains(where: { $0.id == target }) ? target : nil
      }
      let allowFork = snap.map { client.canFork($0.chat) } == true
      let outgoing = client.outgoing[id] ?? []
      let steering = snap?.steeringSubmissions(for: outgoing) ?? []
      let showingOutgoing = transcribingSend || openingDraft || !outgoing.isEmpty
      let artifacts = snap.map { MarkdownArtifacts($0, client: client, preview: $preview) }

      ScrollView {
        LazyVStack(alignment: .leading, spacing: posture.isCompactHeight ? 12 : 16) {
          if let projectDraft, !openingDraft {
            ProjectChatContext(name: projectDraft.name, context: projectDraft.context)
              .task(id: id) { await client.prepareProjectContext(for: id) }
          }
          if let fork, let history = fork.history, !openingDraft {
            forkIntroduction(fork, history: history)
          }
          if let parent = parentChat {
            Button {
              onSelectChat(parent.id)
            } label: {
              HStack(spacing: 6) {
                Image(systemName: "arrow.up.left.circle")
                Text("Worker of “\(parent.displayTitle)”").lineLimit(1)
                Spacer()
                Image(systemName: "chevron.right").font(.caption2)
              }
              .font(.caption.weight(.medium))
              .foregroundStyle(.secondary)
              .padding(.horizontal, 12)
              .padding(.vertical, 8)
              .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10))
            }
            .buttonStyle(.plain)
          }

          if let snap {
            if !showingOutgoing && items.isEmpty && questions.isEmpty && !snap.isBusy && snap.partial.isEmpty
              && (snap.partialThinking ?? "").isEmpty
            {
              ContentUnavailableView(
                liveChat == id ? "Voice with \(snap.chat.agentDisplayName)" : "Chat with \(snap.chat.agentDisplayName)",
                systemImage: liveChat == id ? "waveform" : "bubble.left.and.bubble.right",
                description: Text(liveChat == id
                  ? "Keep this chat open to hear replies. Work continues after you hang up."
                  : (liveDictation ? "Type a message or tap the microphone to dictate." : "Type a message.")))
            }

            ForEach(items) { item in
              switch item {
              case .activity(_, let calls):
                ToolActivityView(tools: calls, onInspect: onInspectTool)
                  .id(item.id)
              case .thinkingGroup(_, let entries):
                ThinkingGroupView(entries: entries)
                  .id(item.id)
              case .exchange(let message, let entry):
                VStack(alignment: .leading, spacing: DispatchStyle.gap) {
                  LinkedAgentMessage(client: client, message: message, chatID: id, navigate: onOpenMessage)
                  if let entry {
                    ForEach((snap.turns ?? []).filter { $0.entryId.map(String.init) == entry }
                      .compactMap(\.unansweredNote), id: \.self) { note in
                      Text(note).font(DispatchStyle.metadata).foregroundStyle(DispatchStyle.secondary)
                    }
                  }
                }
                .id(item.id)
              case .message(let message, let continued):
                if message.isRuntime {
                  TaskInputView(text: message.text, isCompaction: message.isCompaction)
                    .id(item.id)
                } else {
                  let unanswered = (snap.turns ?? []).filter {
                    $0.status == "unanswered" && $0.entryId.map(String.init) == message.entryIdPrefix
                  }
                  DispatchMessageView(
                    client: client,
                    chatAgent: snap.chat.agent,
                    message: message,
                    continued: continued,
                    unansweredNotes: unanswered.compactMap(\.unansweredNote),
                    openAttachment: open,
                    openArtifact: { artifacts?.open($0) },
                    forkHere: allowFork && message.isDialogue ? { startFork(snap.chat, message) } : nil
                  )
                  .id(item.id)
                }
              }
            }

            if !showingOutgoing, !snap.isBusy,
              let message = snap.messages.last(where: \.isDialogue), message.role == "assistant",
              let proposed = ProjectBrief.revision(from: message.text)
            {
              ForEach(client.work.projects.filter {
                !$0.id.isEmpty && $0.conversations.contains(ConversationRef(snap.chat))
              }) { project in
                Button("Review brief · \(project.title)") {
                  var updated = project
                  updated.brief = proposed
                  updated.brief.sessions = project.brief.sessions
                  updated.brief.ongoing = project.brief.ongoing
                  updated.brief.draft = project.brief.draft
                  revision = updated
                }
              }
            }
            if !showingOutgoing, let offer = client.suggestion(in: snap) {
              suggestionActions(snap.chat, key: offer.key, title: offer.title)
            }
            if let thinking = snap.partialThinking, !thinking.isEmpty {
              DispatchThinkingView(text: thinking)
            }
            if !snap.partial.isEmpty {
              MarkdownText(text: snap.partial).equatable()
            }
          }

          ForEach(outgoing) { message in
            let status: SendStatus = message.submissionId.map {
              steering.contains($0) ? .steering : .sent
            } ?? .sending
            outgoingBubble(message.draft, status: status)
          }
          if transcribingSend {
            outgoingBubble(draft.appendingDictation(voice.waveform.preview))
          } else if openingDraft {
            outgoingBubble(draft, status: .opening)
          }

          if let snap {
            statusLine(for: snap, pending: snap.queued - steering.count)

            if let error = snap.displayError, !error.isEmpty {
              Label(error, systemImage: "exclamationmark.circle")
                .font(.subheadline)
                .foregroundStyle(.red)
                .textSelection(.enabled)
            }

            if !childWorkers.isEmpty {
              VStack(alignment: .leading, spacing: 6) {
                Text("Workers (\(childWorkers.count))")
                  .font(.caption.weight(.semibold))
                  .foregroundStyle(.secondary)
                ScrollView(.horizontal, showsIndicators: false) {
                  HStack(spacing: 8) {
                    ForEach(childWorkers) { worker in
                      Button {
                        onSelectChat(worker.id)
                      } label: {
                        HStack(spacing: 6) {
                          ActivityDot(activity: worker.activity)
                          Text(worker.agentDisplayName).font(.caption.weight(.medium))
                          Text("· \(worker.displayTitle)").font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Color(.secondarySystemBackground), in: Capsule())
                      }
                      .buttonStyle(.plain)
                    }
                  }
                }
              }
            }
          } else if let newChat {
            if !openingDraft, let pending = client.pendingCreation {
              ResumeChatCreation(client: client, creation: pending, onSelect: onSelectChat)
            } else if recipient == nil {
              Text("\(DispatchNames.agentName(newChat.agent)) is unavailable.")
                .foregroundStyle(.secondary)
            } else if fork != nil && !acceptsAttachments {
              Text("This agent can’t receive the fork’s conversation history.").foregroundStyle(.secondary)
            } else if !draft.attachments.isEmpty && !acceptsAttachments {
              Text("Remove the attachments or choose an agent that accepts them.")
                .foregroundStyle(.secondary)
            }
          } else if !showingOutgoing {
            ProgressView("Opening conversation…").frame(maxWidth: .infinity).padding(.top, 40)
          }

          if !questions.isEmpty {
            VStack(alignment: .leading, spacing: 12) {
              ForEach(questions) { question in
                VStack(alignment: .leading, spacing: 8) {
                  Label("Needs input", systemImage: "questionmark.bubble")
                    .font(DispatchStyle.title)
                    .foregroundStyle(Color.accentColor)
                  Text(question.text).font(.body.weight(.medium))
                  if let recommendation = question.recommendation {
                    DisclosureGroup("Recommendation") {
                      Text(recommendation)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.top, 4)
                    }
                    .font(.subheadline)
                  }
                }
                .textSelection(.enabled)
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.accentColor.opacity(0.08), in: RoundedRectangle(cornerRadius: 14))
              }
            }
            .id("questions")
          }

          if !client.connected {
            DispatchConnectionStatus(client: client, signIn: signIn)
          } else if !client.error.isEmpty {
            Label(client.error, systemImage: "exclamationmark.circle")
              .font(.caption)
              .foregroundStyle(.red)
              .textSelection(.enabled)
          }

          if client.pending(id) != nil && !client.sending.contains(id) {
            VStack(alignment: .leading, spacing: 6) {
              Text("Delivery hasn’t been confirmed. Your message is saved.").font(.subheadline)
              Button("Retry the same message", systemImage: "arrow.clockwise") {
                Task { await client.send(id) }
              }
              .buttonStyle(.borderedProminent)
              .controlSize(.small)
              .disabled(!client.connected || client.sending.contains(id))
              .accessibilityIdentifier("dispatch-retry")
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: DispatchStyle.radius))
          }

          Color.clear.frame(height: 1).id("__bottom__")
        }
        .frame(maxWidth: 740, alignment: .leading)
        .padding(.horizontal, posture.isCompactHeight ? 14 : 20)
        .padding(.top, posture.isCompactHeight ? 12 : 16)
        .padding(.bottom, 8)
        .frame(maxWidth: .infinity)
      }
      .scrollDismissesKeyboard(.interactively)
      .simultaneousGesture(TapGesture().onEnded { typing = false })
      .onScrollPhaseChange { _, phase in
        readerScrolling = phase == .interacting || phase == .decelerating
      }
      .onScrollGeometryChange(for: CGFloat.self) { g in
        max(
          0,
          g.contentSize.height + g.contentInsets.bottom - g.contentOffset.y - g.containerSize.height)
      } action: { _, distance in
        if readerScrolling { followLatest = distance < 80 }
      }
      .environment(\.markdownArtifacts, artifacts)
      .environment(\.pauseTranscriptFollowing, { followLatest = false })
      .overlay(alignment: .bottomTrailing) {
        if !followLatest && newChat == nil {
          Button {
            followLatest = true
            withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo("__bottom__", anchor: .bottom) }
          } label: {
            Image(systemName: "arrow.down")
              .font(.footnote.weight(.semibold))
              .frame(width: 32, height: 32)
          }
          .buttonStyle(.plain)
          .background(.regularMaterial, in: Circle())
          .overlay(Circle().strokeBorder(Color(.separator).opacity(0.4), lineWidth: 0.5))
          .shadow(color: .black.opacity(0.08), radius: 3, y: 1.5)
          .opacity(0.92)
          .padding(.trailing, 12)
          .padding(.bottom, 8)
          .accessibilityLabel("Jump to latest")
          .accessibilityIdentifier("dispatch-jump-latest")
        }
      }
      .onChange(of: snap?.chat.id, initial: true) { _, _ in
        guard let snap else { return }
        positionedChatId = id
        if linkedTarget != nil { return }
        let target = showingOutgoing ? (id: "__bottom__", anchor: UnitPoint.bottom, follow: true)
          : initialScrollTarget(for: snap, items: items)
        followLatest = target.follow
        DispatchQueue.main.async {
          guard positionedChatId == id else { return }
          proxy.scrollTo(target.id, anchor: target.anchor)
        }
      }
      .onChange(of: [id, linkedTarget], initial: true) { _, _ in
        guard let linkedTarget else { return }
        followLatest = false
        DispatchQueue.main.async {
          guard positionedChatId == id else { return }
          proxy.scrollTo(linkedTarget, anchor: .top)
        }
      }
      .onChange(of: outgoing.last?.id) { _, next in
        if next != nil && followLatest { proxy.scrollTo("__bottom__", anchor: .bottom) }
      }
      .onChange(of: transcribingSend) { _, active in
        if active {
          followLatest = true
          proxy.scrollTo("__bottom__", anchor: .bottom)
        }
      }
      .onChange(of: transcribingSend ? voice.waveform.preview : nil) { _, _ in
        if followLatest { proxy.scrollTo("__bottom__", anchor: .bottom) }
      }
      .onChange(of: questions) { _, next in
        if !next.isEmpty && followLatest { proxy.scrollTo("questions", anchor: .top) }
      }
      .onChange(of: snap?.partial) { _, _ in
        if followLatest { proxy.scrollTo("__bottom__", anchor: .bottom) }
      }
      .onChange(of: snap?.messages.count) { _, _ in
        if followLatest, positionedChatId == id {
          proxy.scrollTo("__bottom__", anchor: .bottom)
        }
      }
      .onChange(of: typing) { _, active in
        if active && followLatest { proxy.scrollTo("__bottom__", anchor: .bottom) }
      }
    }
    .toolbar(.hidden, for: .navigationBar)
    .safeAreaInset(edge: .top, spacing: 0) { conversationHeader }
    .safeAreaInset(edge: .bottom, spacing: 0) { composer }
    .onChange(of: id) { _, _ in
      editingOutcome = nil
      revision = nil
      confirmDiscard = false
      typing = false
      voice.error = nil
    }
    .onChange(of: showStop) { _, shown in if shown { stopAppeared = .now } }
    .onAppear { client.select(id) }
    .fileImporter(isPresented: $files, allowedContentTypes: [.item], allowsMultipleSelection: true)
    { result in
      do {
        for url in try result.get() {
          let access = url.startAccessingSecurityScopedResource()
          defer { if access { url.stopAccessingSecurityScopedResource() } }
          let data = try Data(contentsOf: url)
          try append(
            data, name: url.lastPathComponent,
            mime: UTType(filenameExtension: url.pathExtension)?.preferredMIMEType
              ?? "application/octet-stream")
        }
      } catch { client.error = error.localizedDescription }
    }
    .onChange(of: photoSelection) { _, items in
      guard !items.isEmpty else { return }
      preparing = true
      Task {
        defer {
          photoSelection = []
          preparing = false
        }
        for item in items {
          do {
            guard let bytes = try await item.loadTransferable(type: Data.self) else {
              throw DispatchFailure(message: "This photo could not be loaded.")
            }
            let type = item.supportedContentTypes.first
            if let mime = type?.preferredMIMEType,
              ["image/jpeg", "image/png", "image/webp"].contains(mime)
            {
              try append(
                bytes,
                name: "Photo-\(UUID().uuidString).\(type?.preferredFilenameExtension ?? "jpg")",
                mime: mime)
            } else if let image = UIImage(data: bytes), let converted = image.pngData() {
              try append(converted, name: "Photo-\(UUID().uuidString).png", mime: "image/png")
            } else {
              throw DispatchFailure(message: "This photo could not be opened.")
            }
          } catch { client.error = error.localizedDescription }
        }
      }
    }
    .photosPicker(
      isPresented: $photos, selection: $photoSelection, selectionBehavior: .ordered,
      matching: .images, preferredItemEncoding: .current
    )
    .quickLookPreview($preview)
    .alert("Couldn’t start fork", isPresented: Binding(
      get: { forkError != nil }, set: { if !$0 { forkError = nil } }
    )) { Button("OK", role: .cancel) {} } message: { Text(forkError ?? "") }
    .sheet(item: $revision) { proposed in
      if let project = client.work.projects.first(where: { $0.id == proposed.id }) {
        BriefEditor(client: client, project: project, reviewing: true, brief: proposed.brief)
      }
    }
    .sheet(item: $editingOutcome) { item in
      OutcomeEditor(client: client, item: item, suggestion: accepting)
    }
    .sheet(isPresented: $expanded) {
      NavigationStack {
        TextEditor(text: text).padding().navigationTitle("Message").navigationBarTitleDisplayMode(
          .inline
        )
        .toolbar {
          ToolbarItem(placement: .cancellationAction) { Button("Done") { expanded = false } }
          ToolbarItem(placement: .confirmationAction) {
            Button("Send") {
              expanded = false
              send()
            }.disabled(!canSend)
          }
        }
      }
    }
  }

  private func draftAgentMenu(_ draft: DispatchCreation) -> some View {
    Menu {
      Picker("Agent", selection: Binding(
        get: { draft.agent },
        set: { client.chooseAgent($0, for: id) }
      )) {
        ForEach(draftAgents) { agent in
          Text(agent.displayName + (agent.installation.map { " · \($0)" } ?? "")).tag(agent.id)
        }
      }
      .pickerStyle(.inline)
    } label: {
      HStack(spacing: 10) {
        DispatchAvatarView(client: client, identity: draft.agent, size: 32)
        VStack(alignment: .leading, spacing: 1) {
          HStack(spacing: 6) {
            Text(DispatchNames.agentName(draft.agent)).font(.headline).lineLimit(1)
            Image(systemName: "chevron.down").font(.caption.bold()).foregroundStyle(.secondary)
          }
          Text(recipient?.installation ?? "New conversation").font(.caption).foregroundStyle(.secondary)
        }
      }
      .frame(minHeight: 44)
      .contentShape(Rectangle())
    }
    .padding(.leading, posture.isSingleColumn ? 0 : 12)
    .disabled(draftLocked || client.creating || voice.isActive)
    .accessibilityHint("Change agent")
    .accessibilityIdentifier("dispatch-draft-agent")
  }

  private func startFork(_ chat: DispatchChat, _ message: DispatchMessage) {
    do { onSelectChat(try client.beginFork(chat, through: message)) }
    catch { forkError = error.localizedDescription }
  }

  private func forkIntroduction(_ fork: ConversationFork, history: DispatchAttachment) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      if let source = fork.source.resolve(in: client.chatsById) {
        Button { onSelectChat(source.id) } label: {
          Label(source.displayTitle, systemImage: "arrow.triangle.branch").lineLimit(2)
        }
      }
      Text("Your first message includes the text up to the fork. Files, work and outcomes stay in the original.")
        .foregroundStyle(.secondary)
      Button("Review conversation text", systemImage: "doc.text") { open(history) }
    }.font(.subheadline)
  }

  private func suggestionActions(_ chat: DispatchChat, key: String, title: String) -> some View {
    ViewThatFits(in: .horizontal) {
      HStack(spacing: 18) { suggestionButtons(chat, key: key, title: title) }.fixedSize()
      VStack(alignment: .leading) { suggestionButtons(chat, key: key, title: title) }
    }
    .font(.subheadline)
  }

  @ViewBuilder
  private func suggestionButtons(_ chat: DispatchChat, key: String, title: String) -> some View {
    Button("Track outcome") {
      accepting = key
      editingOutcome = TrackedOutcome(title: title, conversations: [ConversationRef(chat)])
    }.fontWeight(.semibold).frame(minHeight: DispatchStyle.actionSize)
    Button("Keep exploring") { client.keepExploring(key) }.frame(minHeight: DispatchStyle.actionSize)
  }

  @ViewBuilder
  private func workActions(_ chat: DispatchChat) -> some View {
    let tracked = client.tracking(chat)
    let ref = ConversationRef(chat)
    let projects = client.work.projects.filter { !$0.id.isEmpty && !$0.conversations.contains(ref) }
    let other = client.work.items.filter { !$0.conversations.contains(ref) }
    Section {
      Button("Track outcome", systemImage: "scope") {
        let offer = snapshot.flatMap { client.suggestion(in: $0) }
        accepting = offer?.key
        editingOutcome = TrackedOutcome(title: offer?.title ?? "", conversations: [ref])
      }
      if !projects.isEmpty {
        Menu("Link to project", systemImage: "folder") {
          ForEach(projects) { project in
            Button(project.title) {
              _ = client.saveLinks(project.links + [ref], for: project.id)
            }
          }
        }
      }
      if !other.isEmpty {
        Menu("Link to outcome", systemImage: "link") {
          ForEach(other) { item in
            Button(item.tracking ? item.label : "Suggested · \(item.label)") {
              var linked = item
              linked.conversations.append(ref)
              client.saveOutcome(linked)
            }
          }
        }
      }
      ForEach(tracked) { item in
        Button(item.label, systemImage: "pencil") {
          accepting = nil
          editingOutcome = item
        }
      }
    }
    Section {
      if let snapshot, client.canFork(snapshot.chat),
        let last = snapshot.messages.last(where: \.isDialogue)
      {
        Button("Fork from here", systemImage: "arrow.triangle.branch") {
          startFork(snapshot.chat, last)
        }
      }
      if let source = fork?.source.resolve(in: client.chatsById) {
        Button("Original · \(source.displayTitle)", systemImage: "arrow.uturn.left") {
          onSelectChat(source.id)
        }
      }
      ForEach(client.branches(of: chat)) { branch in
        Button(branch.displayTitle, systemImage: "arrow.triangle.branch") { onSelectChat(branch.id) }
      }
    }
  }

  private func forkHeader(_ fork: ConversationFork) -> some View {
    HStack {
      Text("New fork · \(DispatchNames.agentName(fork.agent))")
        .lineLimit(1).font(.subheadline.weight(.semibold))
      Spacer()
      Button("Discard") { confirmDiscard = true }
        .foregroundStyle(.red).disabled(draftLocked)
        .confirmationDialog("Discard this unsent fork?", isPresented: $confirmDiscard) {
          Button("Discard fork", role: .destructive) {
            do {
              try client.discardFork(id)
              if let source = fork.source.resolve(in: client.chatsById) { onSelectChat(source.id) }
              else { onBack() }
            } catch { client.error = error.localizedDescription }
          }
        }
    }.padding(.horizontal, DispatchStyle.gap)
  }

  private var conversationMenu: some View {
    Menu {
      if let chat { workActions(chat) }
      if !posture.isSingleColumn {
        Button(
          sidebarShown ? "Hide sidebar" : "Show sidebar", systemImage: "sidebar.left",
          action: onToggleSidebar
        )
        .keyboardShortcut("s", modifiers: [.command, .shift])
        .accessibilityIdentifier("dispatch-toggle-sidebar")
      }
      Button(
        inspectorShown ? "Hide inspector" : "Show inspector", systemImage: "sidebar.right",
        action: onToggleInspector
      )
      .keyboardShortcut("i", modifiers: .command)
      .accessibilityIdentifier("dispatch-toggle-inspector")
      if let chat, !chat.isActive {
        let reviewed = client.isReviewed(chat)
        Button(
          reviewed ? "Mark unreviewed" : "Mark reviewed",
          systemImage: reviewed ? "checkmark.circle.fill" : "checkmark.circle"
        ) {
          client.toggleReviewed(chat.id)
        }
        .keyboardShortcut("e", modifiers: .command)
        .accessibilityIdentifier("dispatch-toggle-reviewed")
      }
    } label: {
      Image(systemName: "ellipsis")
        .actionIcon()
    }
    .accessibilityLabel("Conversation actions")
  }

  private var conversationHeader: some View {
    HStack(spacing: 0) {
      if posture.isSingleColumn || canGoBack {
        Button(action: onBack) {
          Image(systemName: "chevron.left").actionIcon()
        }
        .accessibilityLabel("Back")
        .accessibilityIdentifier("dispatch-back")
      }
      if let newChat {
        if let fork { forkHeader(fork) }
        else {
          draftAgentMenu(newChat)
          Spacer(minLength: 0)
        }
      } else {
        ConversationTitle(title: conversationTitle, agent: chat?.agentDisplayName ?? "Dispatch",
          activity: snapshot?.activity ?? chat?.activity,
          outcome: chat.flatMap { client.tracking($0).first?.label }, forked: fork != nil)
          .padding(.leading, posture.isSingleColumn || canGoBack ? 0 : DispatchStyle.inset)
      }
      if liveChat == nil && !readOnly && fork?.history == nil && projectDraft == nil { liveButton }
      if newChat == nil {
        conversationMenu
      }
    }
    .foregroundStyle(.primary)
    .buttonStyle(.plain)
    .padding(.horizontal, 8)
    .padding(.vertical, posture.isCompactHeight ? 0 : 6)
    .background(.ultraThinMaterial)
  }

  @ViewBuilder
  private func statusLine(for snapshot: DispatchSnapshot, pending: Int) -> some View {
    if snapshot.isBusy {
      HStack(spacing: 8) {
        ProgressView().controlSize(.small)
        let base = snapshot.liveActivityText
        let stopText = client.stopNoticedChatId == id ? " · Stop requested" : ""
        let queuedText = pending > 0 ? " · \(pending) pending" : ""
        Text("\(base.isEmpty ? "Working…" : base)\(stopText)\(queuedText)")
          .font(.subheadline)
          .foregroundStyle(.secondary)
      }
    } else if !snapshot.idleOutcomeText.isEmpty {
      Label(snapshot.idleOutcomeText, systemImage: "stop.circle")
        .font(.caption)
        .foregroundStyle(.secondary)
    }
  }

  private func outgoingBubble(_ draft: DispatchDraft, status: SendStatus? = nil) -> some View {
    VStack(alignment: .trailing, spacing: 5) {
      if draft.isEmpty {
        Label("Voice message", systemImage: "waveform")
          .padding(.horizontal, 15)
          .padding(.vertical, 11)
          .background(Color.blue.opacity(0.10), in: RoundedRectangle(cornerRadius: 20))
      } else {
        let message = DispatchMessage(id: "outgoing", role: "user", text: draft.text,
          author: client.currentUser?.name, attachments: draft.attachments)
        DispatchMessageView(client: client, chatAgent: chat?.agent ?? "", message: message,
          continued: false, unansweredNotes: [], openAttachment: open, openArtifact: { _ in })
      }
      status
    }
    .frame(maxWidth: .infinity, alignment: .trailing)
  }

  private var composer: some View {
    VStack(alignment: .leading, spacing: posture.isCompactHeight ? 5 : 8) {
      if let call = client.call, call.id == id {
        LiveVoiceBar(client: client, call: call, returnToCall: nil)
      }
      if !movingDraft && !transcribingSend && !draft.attachments.isEmpty {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack {
            ForEach(Array(draft.attachments.enumerated()), id: \.offset) { index, file in
              HStack(spacing: 6) {
                Button {
                  open(file)
                } label: {
                  Label(file.name, systemImage: file.isRecording ? "play.circle"
                    : file.mimeType.hasPrefix("image/") ? "photo" : "doc")
                    .lineLimit(1)
                }
                Button("Remove \(file.name)", systemImage: "xmark.circle.fill") {
                  var d = draft
                  d.attachments.remove(at: index)
                  client.updateDraft(id, d)
                }.labelStyle(.iconOnly).disabled(draftLocked)
              }.font(.caption).padding(.horizontal, 10).padding(.vertical, 6).background(
                .quaternary, in: RoundedRectangle(cornerRadius: 10))
            }
          }
        }
      }

      VoiceRecordingBar(voice: voice, canSend: canSubmit)
      if readOnly && client.pending(id) == nil {
        HStack(spacing: 10) {
          Image(systemName: "lock").foregroundStyle(.secondary)
          Text(
            snapshot?.readOnly == "worker" && parentChat?.addressable == false
              ? "Worker conversation run by a task."
              : (snapshot?.readOnlyReason ?? "Read-only conversation.")
          )
          .font(.subheadline)
          .foregroundStyle(.secondary)
          Spacer(minLength: 4)
          if let parent = parentChat {
            Button("Open parent") { onSelectChat(parent.id) }
              .buttonStyle(.bordered)
              .controlSize(.small)
          }
        }
        .padding(.vertical, 4)
      } else if !voice.isActive {
        HStack(alignment: .bottom, spacing: 2) {
          composerMenu
          TextField(
            busy ? "Steer active work…" : "Message \(recipient?.displayName ?? chat?.agentDisplayName ?? "agent")",
            text: text, axis: .vertical
          )
          .lineLimit(1...(posture.isCompactHeight ? 3 : 6))
          .multilineTextAlignment(draft.text.isEmpty && !typing ? .center : .leading)
          .focused($typing)
          .disabled(draftLocked)
          .padding(.vertical, 10)
          .frame(minHeight: 44)
          .accessibilityIdentifier("dispatch-message")
          if preparing { ProgressView().controlSize(.small) }
          if liveChat == nil && !draftLocked { micButton }
          primaryActionButton
        }
        .modifier(ComposerBackground())
      }
    }
    .frame(maxWidth: 740)
    .padding(.horizontal, posture.isCompactHeight ? 12 : 16)
    .padding(.vertical, posture.isCompactHeight ? 6 : 10)
    .frame(maxWidth: .infinity)
    .background(Color(.systemBackground))
  }

  private var composerMenu: some View {
    Menu {
      if acceptsAttachments {
        Button("Photo Library", systemImage: "photo") { photos = true }
        Button("Choose Files", systemImage: "doc") { files = true }
      }
      Button("Expand message", systemImage: "arrow.up.left.and.arrow.down.right") {
        typing = false
        expanded = true
      }
      if typing {
        Button("Dismiss keyboard", systemImage: "keyboard.chevron.compact.down") { typing = false }
      }
    } label: {
      Image(systemName: "plus").actionIcon(.title3).foregroundStyle(.primary)
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Message options")
    .disabled(preparing || draftLocked)
  }

  private var liveButton: some View {
    Menu {
      Text("GPT-Live audio is metered. Calls stay live in the background.")
      if let agent = recipient?.id ?? chat?.agent, client.creatableAgents.contains(where: { $0.id == agent }) {
        Button("New voice chat", systemImage: "plus.bubble") {
          typing = false
          Task {
            do {
              let fresh = try await client.create(agent: agent)
              guard client.selectedChatIs(id), liveChat == nil else { return }
              onSelectChat(fresh)
              client.startVoice(fresh)
            } catch { client.error = error.localizedDescription }
          }
        }
      }
      if newChat == nil {
        Button("Continue this chat", systemImage: "arrow.uturn.forward.bubble") {
          typing = false
          client.startVoice(id)
        }
      }
    } label: {
      Image(systemName: "waveform").actionIcon()
    }
    .accessibilityLabel(newChat == nil ? "New or continuing voice chat" : "New voice chat")
    .accessibilityIdentifier("dispatch-live-voice")
    .disabled(voice.isActive || readOnly || !client.connected || client.creating
      || (newChat == nil ? snapshot == nil : recipient == nil || client.pendingCreation != nil))
  }

  private var liveDictation: Bool {
    client.connected && client.currentUser?.dictation == "gpt-live-transcribe"
  }

  private var micButton: some View {
    Button {
      guard liveDictation else {
        voice.error = client.connected
          ? "OpenAI dictation is unavailable for this account."
          : "Reconnect to Dispatch to use OpenAI dictation."
        return
      }
      typing = false
      let account = client.account
      let target = newChat
      let context = ["Dispatch", "iOS", recipient?.displayName ?? chat?.agentDisplayName].compactMap { $0 }
      voice.start(
        in: id, context: context, liveToken: client.dictationToken,
        keepAudio: acceptsAttachments && client.currentUser?.dictationAudio == true
      ) { dictated, recording, submit in
        guard account == client.account,
          !dictated.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        client.appendDictatedText(dictated, recording: recording, to: id)
        if submit && client.selectedChatIs(id) && newChat == target && canSend { send() }
      }
    } label: {
      Image(systemName: liveDictation ? "mic" : "mic.slash").actionIcon(.title3)
    }
    .buttonStyle(.plain)
    .disabled(preparing || client.sending.contains(id))
    .accessibilityLabel(liveDictation ? "Dictate message with OpenAI" : "OpenAI dictation unavailable")
    .accessibilityIdentifier("dispatch-mic")
  }

  @ViewBuilder
  private var primaryActionButton: some View {
    if showStop {
      Button {
        guard Date().timeIntervalSince(stopAppeared) >= 0.5 else { return }
        Task { await client.stop(id) }
      } label: {
        Image(systemName: "stop.fill")
          .frame(width: 36, height: 36)
          .foregroundStyle(Color(.systemBackground))
          .background(Color.primary, in: Circle())
          .actionTarget()
      }
      .disabled(client.stopping.contains(id))
      .accessibilityLabel("Stop response")
      .accessibilityIdentifier("dispatch-stop")
    } else if !draft.isEmpty || client.sending.contains(id) {
      Button(action: send) {
        Group {
          if client.sending.contains(id) {
            ProgressView().tint(.white)
          } else {
            Image(systemName: "arrow.up").fontWeight(.semibold)
          }
        }
        .frame(width: 36, height: 36)
        .foregroundStyle(canSend ? Color.white : Color.secondary)
        .background(canSend ? Color.accentColor : Color(.tertiarySystemFill), in: Circle())
        .actionTarget()
      }
      .disabled(!canSend)
      .accessibilityLabel("Send message")
      .accessibilityIdentifier("dispatch-send")
      .keyboardShortcut(.return, modifiers: .command)
    }
  }

  private func send() {
    if liveChat == id { typing = false }
    followLatest = true
    if let newChat {
      typing = false
      Task {
        do {
          let chatId = try await client.create(agent: newChat.agent, fromDraft: newChat)
          onSelectChat(chatId)
          await client.send(chatId)
        } catch { client.error = error.localizedDescription }
      }
    } else {
      Task { await client.send(id) }
    }
  }

  private func append(_ data: Data, name: String, mime: String) throws {
    guard
      ["image/jpeg", "image/png", "image/webp"].contains(mime)
        || String(data: data, encoding: .utf8) != nil
    else {
      throw DispatchFailure(
        message:
          "Dispatch supports images and UTF-8 text files. \(name) is not supported by the server.")
    }
    let nativeMime = mime.hasPrefix("image/") ? mime : "text/plain"
    var d = draft
    d.attachments.append(
      DispatchAttachment(name: name, mimeType: nativeMime, data: data.base64EncodedString()))
    client.updateDraft(id, d)
  }

  private func open(_ file: DispatchAttachment) {
    do {
      guard let data = Data(base64Encoded: file.data) else {
        throw DispatchFailure(message: "This attachment could not be opened.")
      }
      preview = try DispatchClient.previewFile(data, name: file.name)
    } catch { client.error = error.localizedDescription }
  }
}

private struct DispatchThinkingView: View {
  let text: String
  @State private var expanded = false
  var body: some View {
    DisclosureGroup("Thinking", isExpanded: $expanded) {
      MarkdownText(text: text).equatable().padding(.top, 8)
    }
    .font(.subheadline)
    .foregroundStyle(.secondary)
  }
}

private struct DispatchMessageView: View {
  @ObservedObject var client: DispatchClient
  let chatAgent: String
  let message: DispatchMessage
  let continued: Bool
  let unansweredNotes: [String]
  let openAttachment: (DispatchAttachment) -> Void
  let openArtifact: (DispatchArtifact) -> Void
  var forkHere: (() -> Void)? = nil

  private var authorIdentity: String {
    DispatchNames.authorAgent(chatAgent: chatAgent, author: message.author)
  }
  private var authorLabel: String {
    if message.isUser { return message.author ?? "You" }
    return message.author ?? DispatchNames.agentName(chatAgent)
  }
  private var isProgressPing: Bool {
    message.background == true
      && !message.isUser
      && (message.attachments ?? []).isEmpty
      && (message.artifacts ?? []).isEmpty
      && message.details == nil
      && message.text.count < 420
  }

  var body: some View {
    if isProgressPing {
      progressView
    } else {
      fullMessageView
    }
  }

  private var progressView: some View {
    HStack(alignment: .top, spacing: 10) {
      Rectangle()
        .fill(Color.secondary.opacity(0.28))
        .frame(width: 2)
        .padding(.vertical, 2)
      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 6) {
          if !continued {
            DispatchAvatarView(client: client, identity: authorIdentity, size: 18)
            Text(authorLabel).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
          }
          if let at = message.at {
            Text(DispatchDates.messageTimestamp(at))
              .font(.caption2)
              .foregroundStyle(.tertiary)
          }
        }
        Text(message.text)
          .font(.subheadline)
          .foregroundStyle(.secondary)
          .textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .padding(.leading, 4)
    .frame(maxWidth: .infinity, alignment: .leading)
    .contextMenu {
      Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = message.text }
      ShareLink(item: message.text)
    }
    .accessibilityElement(children: .contain)
    .accessibilityLabel(authorLabel)
  }

  private var fullMessageView: some View {
    VStack(alignment: message.isUser ? .trailing : .leading, spacing: 8) {
      if !continued && (message.isUser ? message.author != nil : authorIdentity != chatAgent) {
        Text(authorLabel).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
      }

      if message.background == true, message.text.isEmpty, let at = message.at {
        Text(DispatchDates.messageTimestamp(at))
          .font(.caption)
          .foregroundStyle(.secondary)
      }
      if let thinking = message.thinking, !thinking.isEmpty {
        DispatchThinkingView(text: thinking)
      }
      if let commentary = message.commentary, !commentary.isEmpty,
        commentary.trimmingCharacters(in: .whitespacesAndNewlines)
          != message.text.trimmingCharacters(in: .whitespacesAndNewlines)
      {
        MarkdownText(text: commentary).equatable().foregroundStyle(.secondary)
      }
      if !message.text.isEmpty {
        if message.isUser {
          Text(message.text)
            .textSelection(.enabled)
            .padding(.horizontal, 15)
            .padding(.vertical, 11)
            .background(Color.blue.opacity(0.10), in: RoundedRectangle(cornerRadius: 20))
            .padding(.leading, 28)
        } else {
          if let suggestion = message.suggestedOutcome,
            let heading = message.text.range(of: "**Suggested outcome**", options: .backwards)
          {
            let introduction = message.text[..<heading.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
            if !introduction.isEmpty { MarkdownText(text: introduction).equatable() }
            OutcomeSuggestion(title: suggestion)
          } else {
            MarkdownText(text: message.text).equatable()
          }
        }
      }
      ForEach(unansweredNotes, id: \.self) { note in
        Text(note).font(.caption).foregroundStyle(.secondary)
      }
      if let error = message.error, !error.isEmpty {
        Label(error, systemImage: "exclamationmark.circle")
          .font(.caption)
          .foregroundStyle(.red)
          .textSelection(.enabled)
      }
      ForEach(Array((message.attachments ?? []).enumerated()), id: \.offset) { _, file in
        Button {
          openAttachment(file)
        } label: {
          if file.mimeType.hasPrefix("image/"), let data = Data(base64Encoded: file.data),
            let image = UIImage(data: data)
          {
            Image(uiImage: image).resizable().scaledToFit().frame(maxHeight: 240).clipShape(
              RoundedRectangle(cornerRadius: 12))
          } else {
            Label(file.name, systemImage: file.isRecording ? "play.circle.fill" : "doc")
          }
        }.accessibilityLabel("Open \(file.name)")
      }
      ForEach(message.artifacts ?? []) { artifact in
        Button {
          openArtifact(artifact)
        } label: {
          Label(
            artifact.formattedSize.map { "\(artifact.name) (\($0))" } ?? artifact.name,
            systemImage: "arrow.down.doc")
        }
        .font(.subheadline)
      }
      if let details = message.details {
        ReplyDetailsView(details: details)
      }
      if !message.isUser, !message.text.isEmpty {
        MessageFooter(text: message.text, at: message.at, forkHere: forkHere)
      }
    }
    .frame(maxWidth: .infinity, alignment: message.isUser ? .trailing : .leading)
    .accessibilityElement(children: .contain)
    .accessibilityLabel(authorLabel)
  }
}

struct ComposerBackground: ViewModifier {
  func body(content: Content) -> some View {
    content
      .padding(.horizontal, 4)
      .padding(.vertical, 2)
      .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 24))
      .overlay(
        RoundedRectangle(cornerRadius: 24)
          .strokeBorder(Color(.separator).opacity(0.45), lineWidth: 0.75)
      )
      .shadow(color: .black.opacity(0.05), radius: 6, y: 2)
  }
}
