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
  var supportsSideInspector: Bool { self != .collapsedPortrait }

  var sidebarWidth: CGFloat {
    switch self {
    case .collapsedPortrait: return 0
    case .collapsedLandscape: return 238
    case .expandedPortrait: return 256
    case .expandedLandscape: return 272
    }
  }

  var inspectorWidth: CGFloat {
    switch self {
    case .collapsedPortrait: return 0
    case .collapsedLandscape: return 278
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

  @State private var selectedId: String?
  @State private var sidebarTab: SidebarTab = .chats
  @State private var agentFilter: String?
  @State private var statusFilter: SidebarStatusFilter = .all
  @State private var search = ""
  @State private var expandedParents: Set<String> = []
  @State private var showSidebar = true
  @State private var showInspector = false
  @State private var inspectorTab: InspectorTab = .tools
  @State private var focusedToolId: String?
  @State private var settings = false
  @State private var newChat = false
  @State private var inspectorPreview: URL?

  var body: some View {
    GeometryReader { geometry in
      let posture = DuoPosture.resolve(
        size: geometry.size, isAccessibilityType: dynamicTypeSize.isAccessibilitySize)
      content(for: posture)
        .frame(width: geometry.size.width, height: geometry.size.height)
    }
    .onChange(of: scenePhase, initial: true) { _, phase in
      client.setActive(phase == .active)
    }
    .onChange(of: client.account) { _, _ in
      selectedId = nil
      search = ""
      agentFilter = nil
      statusFilter = .all
      showInspector = false
    }
    .onChange(of: selectedId) { _, next in
      client.select(next)
      if let next { revealInSidebar(next) }
      focusedToolId = nil
    }
    .sheet(isPresented: $settings) { DispatchSettingsView(client: client) }
    .sheet(isPresented: $newChat) {
      DispatchAgentPicker(client: client) { id in
        selectedId = id
        newChat = false
      }
    }
    .quickLookPreview($inspectorPreview)
  }

  @ViewBuilder
  private func content(for posture: DuoPosture) -> some View {
    if posture.isSingleColumn {
      NavigationStack {
        if let id = selectedId {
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
          if let id = selectedId {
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
              },
              onSettings: { settings = true }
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

  private func sidebarPane(posture: DuoPosture) -> some View {
    DispatchSidebarView(
      client: client,
      selectedId: $selectedId,
      tab: $sidebarTab,
      agentFilter: $agentFilter,
      statusFilter: $statusFilter,
      search: $search,
      expandedParents: $expandedParents,
      compact: posture.isCompactHeight,
      highlightSelection: !posture.isSingleColumn,
      onSelect: { selectChat($0) },
      onNewChat: { newChat = true },
      onSettings: { settings = true }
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
      onBack: {
        showInspector = false
        selectedId = nil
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
      onSelectChat: { selectChat($0) },
      signIn: { settings = true }
    )
  }

  private func inspectorPane(id: String) -> some View {
    DispatchInspectorView(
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
      onOpenArtifact: { artifact in
        Task {
          do { inspectorPreview = try await client.artifact(artifact, chat: id) } catch {
            client.error = error.localizedDescription
          }
        }
      },
      onClose: {
        withAnimation(.easeInOut(duration: 0.2)) { showInspector = false }
      }
    )
  }

  private func selectChat(_ id: String) {
    selectedId = id
    revealInSidebar(id)
  }

  private func revealInSidebar(_ id: String) {
    let byId = client.chatsById
    guard let chat = byId[id] else { return }
    let targetTab = client.tab(for: chat, byId: byId)
    if sidebarTab != targetTab { sidebarTab = targetTab }
    for ancestor in client.ancestors(of: id) {
      expandedParents.insert(ancestor)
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
  let onSettings: () -> Void

  private var activeChats: [DispatchChat] {
    client.chats.filter(\.isActive).sorted(by: DispatchClient.newestFirst)
  }
  private var unreviewedRuns: [DispatchChat] {
    let byId = client.chatsById
    return client.chats
      .filter { chat in
        (chat.parentId == nil || byId[chat.parentId!] == nil)
          && client.tab(for: chat, byId: byId) == .runs
          && client.needsReview(chat)
      }
      .sorted(by: DispatchClient.newestFirst)
  }
  private var creatableAgents: [DispatchAgent] {
    client.agents.filter { $0.capabilities?.create != false }
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        if client.origin.isEmpty {
          ContentUnavailableView {
            Label("Dispatch", systemImage: "bubble.left.and.bubble.right")
          } description: {
            Text("Connect to your Dispatch Web installation to interact with and review your agents.")
          } actions: {
            Button("Connect to Dispatch", action: onSettings).buttonStyle(.borderedProminent)
          }
          .padding(.top, 40)
        } else {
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
                    DispatchAvatarView(client: client, identity: run.agent, size: 28)
                    VStack(alignment: .leading, spacing: 2) {
                      Text(run.displayTitle).font(.subheadline.weight(.medium)).lineLimit(1)
                      Text("\(run.agentDisplayName) · \(DispatchDates.shortLabel(for: run.createdAt))")
                        .font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                  }
                  .padding(10)
                  .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))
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
                    DispatchAvatarView(client: client, identity: chat.agent, size: 28)
                    VStack(alignment: .leading, spacing: 2) {
                      Text(chat.displayTitle).font(.subheadline.weight(.medium)).lineLimit(1)
                      HStack(spacing: 5) {
                        ActivityDot(activity: chat.activity)
                        Text(chat.agentDisplayName).font(.caption).foregroundStyle(.secondary)
                      }
                    }
                    Spacer()
                    ProgressView().controlSize(.small)
                  }
                  .padding(10)
                  .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))
                }
                .buttonStyle(.plain)
              }
            }
          }

          if !creatableAgents.isEmpty {
            VStack(alignment: .leading, spacing: 10) {
              Text("Start a conversation").font(.headline)
              LazyVGrid(
                columns: [GridItem(.adaptive(minimum: posture.isCompactHeight ? 165 : 190), spacing: 10)],
                spacing: 10
              ) {
                ForEach(creatableAgents) { agent in
                  Button {
                    onStartAgent(agent.id)
                  } label: {
                    HStack(alignment: .top, spacing: 10) {
                      DispatchAvatarView(client: client, identity: agent.id, size: 32)
                      VStack(alignment: .leading, spacing: 3) {
                        Text(agent.displayName).font(.subheadline.weight(.semibold)).lineLimit(1)
                        if !agent.description.isEmpty {
                          Text(agent.description).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                        }
                      }
                      Spacer(minLength: 0)
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))
                  }
                  .buttonStyle(.plain)
                  .disabled(!client.connected || client.creating)
                }
              }
            }
          }
        }
      }
      .frame(maxWidth: 720, alignment: .leading)
      .padding(posture.isCompactHeight ? 14 : 22)
      .frame(maxWidth: .infinity)
    }
    .navigationTitle(client.displayName)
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
    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))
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
  @Environment(\.dismiss) private var dismiss
  @State private var address = ""
  @State private var username = ""
  @State private var password = ""
  @State private var working = false
  @State private var problem = ""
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
            working = true
            problem = ""
            Task {
              do {
                try await client.connect(to: address, username: username, password: password)
                password = ""
                dismiss()
              } catch { problem = error.localizedDescription }
              working = false
            }
          } label: {
            if working { ProgressView("Connecting…") } else { Text("Connect to Dispatch") }
          }.disabled(
            working || address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
              || !client.sending.isEmpty || client.creating
          ).accessibilityIdentifier("dispatch-connect")
        } header: {
          Text("Dispatch Web connection")
        } footer: {
          Text("Sign in with the account you use for Dispatch Web.")
        }
        if !problem.isEmpty { Text(problem).foregroundStyle(.red).textSelection(.enabled) }
        if !client.origin.isEmpty {
          Section {
            LabeledContent("Server", value: client.displayName)
            if let name = client.currentUser?.name ?? client.currentUser?.handle {
              LabeledContent("Account", value: name)
            }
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
  }
}

private struct DispatchAgentPicker: View {
  @ObservedObject var client: DispatchClient
  let selected: (String) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var search = ""
  @State private var problem = ""

  var body: some View {
    NavigationStack {
      List {
        if !problem.isEmpty { Text(problem).foregroundStyle(.red) }
        ForEach(
          client.agents.filter {
            search.isEmpty || $0.id.localizedCaseInsensitiveContains(search)
              || $0.displayName.localizedCaseInsensitiveContains(search)
              || $0.description.localizedCaseInsensitiveContains(search)
          }
        ) { agent in
          Button {
            Task {
              do { selected(try await client.create(agent: agent.id)) } catch {
                problem = error.localizedDescription
              }
            }
          } label: {
            HStack(spacing: 12) {
              DispatchAvatarView(client: client, identity: agent.id, size: 34)
              VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 6) {
                  Text(agent.displayName).font(.headline).foregroundStyle(.primary)
                  if let install = agent.installation {
                    Text(install).font(.caption).foregroundStyle(.secondary)
                  }
                }
                if !agent.description.isEmpty {
                  Text(agent.description).font(.subheadline).foregroundStyle(.secondary)
                }
              }
              Spacer()
            }.padding(.vertical, 4)
          }
          .disabled(client.creating || agent.capabilities?.create == false)
          .accessibilityIdentifier("dispatch-agent-\(agent.id)")
        }
        if client.creating { ProgressView("Opening conversation…") }
      }
      .searchable(text: $search, prompt: "Find an agent")
      .navigationTitle("New conversation").navigationBarTitleDisplayMode(.inline)
      .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
    }
  }
}

private struct DispatchConversationView: View {
  @ObservedObject var client: DispatchClient
  @ObservedObject var voice: VoiceDictation
  let id: String
  let posture: DuoPosture
  let sidebarShown: Bool
  let inspectorShown: Bool
  let onBack: () -> Void
  let onToggleSidebar: () -> Void
  let onToggleInspector: () -> Void
  let onInspectTool: (DispatchTool) -> Void
  let onSelectChat: (String) -> Void
  let signIn: () -> Void

  @State private var followLatest = true
  @State private var readerScrolling = false
  @State private var scrollPosition = ScrollPosition(edge: .bottom)
  @State private var files = false
  @State private var photos = false
  @State private var photoSelection: [PhotosPickerItem] = []
  @State private var preparing = false
  @State private var expanded = false
  @State private var preview: URL?
  @State private var stopAppeared = Date.distantPast
  @FocusState private var typing: Bool

  private var snapshot: DispatchSnapshot? { client.snapshot(id) }
  private var chat: DispatchChat? { snapshot?.chat ?? client.chats.first { $0.id == id } }
  private var parentChat: DispatchChat? { chat.flatMap { client.parent(of: $0) } }
  private var childWorkers: [DispatchChat] { client.workers(of: id) }
  private var draft: DispatchDraft { client.draft(id) }
  private var text: Binding<String> {
    Binding(
      get: { draft.text },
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
  private var canSend: Bool {
    client.connected && !readOnly && !draft.isEmpty && client.pending(id) == nil
      && !client.sending.contains(id) && !preparing
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: posture.isCompactHeight ? 14 : 20) {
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

        if let snapshot {
          let items = ConversationItem.build(from: snapshot)
          if items.isEmpty && !snapshot.isBusy && snapshot.partial.isEmpty
            && (snapshot.partialThinking ?? "").isEmpty
          {
            ContentUnavailableView(
              "Chat with \(snapshot.chat.agentDisplayName)",
              systemImage: "bubble.left.and.bubble.right",
              description: Text("Send a message to get started."))
          }

          ForEach(items) { item in
            switch item {
            case .activity(_, let calls):
              ToolActivityView(tools: calls, onInspect: onInspectTool)
            case .message(let message, let continued):
              if message.isRuntime {
                TaskInputView(text: message.text)
              } else {
                let unanswered = (snapshot.turns ?? []).filter {
                  $0.status == "unanswered" && $0.entryId.map(String.init) == message.entryIdPrefix
                }
                DispatchMessageView(
                  client: client,
                  chatAgent: snapshot.chat.agent,
                  message: message,
                  continued: continued,
                  unansweredNotes: unanswered.compactMap(\.unansweredNote),
                  openAttachment: open,
                  openArtifact: { artifact in
                    Task {
                      do { preview = try await client.artifact(artifact, chat: id) } catch {
                        client.error = error.localizedDescription
                      }
                    }
                  })
              }
            }
          }

          if let thinking = snapshot.partialThinking, !thinking.isEmpty {
            DispatchThinkingView(text: thinking)
          }
          if !snapshot.partial.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
              HStack(spacing: 8) {
                DispatchAvatarView(client: client, identity: snapshot.chat.agent, size: 22)
                Text(snapshot.chat.agentDisplayName).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
              }
              MarkdownText(text: snapshot.partial)
            }
          }

          statusLine(for: snapshot)

          if let error = snapshot.error, !error.isEmpty {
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
        } else {
          ProgressView("Opening conversation…").frame(maxWidth: .infinity).padding(.top, 40)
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
          .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 12))
        }
      }
      .frame(maxWidth: 740, alignment: .leading)
      .padding(.horizontal, posture.isCompactHeight ? 14 : 20)
      .padding(.vertical, posture.isCompactHeight ? 12 : 18)
      .frame(maxWidth: .infinity)
    }
    .scrollPosition($scrollPosition)
    .defaultScrollAnchor(.bottom, for: .initialOffset)
    .defaultScrollAnchor(followLatest ? .bottom : nil, for: .sizeChanges)
    .defaultScrollAnchor(.top, for: .alignment)
    .scrollDismissesKeyboard(.interactively)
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
    .environment(\.pauseTranscriptFollowing, { followLatest = false })
    .overlay(alignment: .bottom) {
      if !followLatest {
        Button("Latest", systemImage: "arrow.down") {
          followLatest = true
          scrollPosition.scrollTo(edge: .bottom)
        }
        .buttonStyle(.bordered).background(.regularMaterial, in: Capsule()).padding(8)
      }
    }
    .navigationBarTitleDisplayMode(.inline)
    .navigationBarBackButtonHidden(posture.isSingleColumn)
    .toolbar {
      ToolbarItem(placement: .topBarLeading) {
        if posture.isSingleColumn {
          Button("Back", systemImage: "chevron.left", action: onBack)
            .accessibilityIdentifier("dispatch-back")
        } else {
          Button(
            sidebarShown ? "Hide sidebar" : "Show sidebar",
            systemImage: "sidebar.left",
            action: onToggleSidebar
          )
          .accessibilityIdentifier("dispatch-toggle-sidebar")
        }
      }

      ToolbarItem(placement: .principal) {
        HStack(spacing: 8) {
          if let agent = chat?.agent {
            DispatchAvatarView(client: client, identity: agent, size: posture.isCompactHeight ? 22 : 26)
          }
          VStack(alignment: .leading, spacing: 1) {
            Text(chat?.displayTitle ?? "Conversation")
              .font(posture.isCompactHeight ? .subheadline.weight(.semibold) : .headline)
              .lineLimit(1)
            HStack(spacing: 4) {
              ActivityDot(activity: snapshot?.activity ?? chat?.activity)
              Text(chat?.agentDisplayName ?? "Dispatch")
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            }
          }
        }
      }

      if let chat, !chat.isActive {
        ToolbarItem(placement: .topBarTrailing) {
          let reviewed = client.isReviewed(chat)
          Button(
            reviewed ? "Mark unreviewed" : "Mark reviewed",
            systemImage: reviewed ? "checkmark.circle.fill" : "checkmark.circle"
          ) {
            client.toggleReviewed(chat.id)
          }
          .tint(reviewed ? .green : nil)
          .accessibilityIdentifier("dispatch-toggle-reviewed")
        }
      }

      ToolbarItem(placement: .topBarTrailing) {
        Button(
          inspectorShown ? "Hide inspector" : "Show inspector",
          systemImage: "sidebar.right",
          action: onToggleInspector
        )
        .tint(inspectorShown ? .accentColor : nil)
        .accessibilityIdentifier("dispatch-toggle-inspector")
      }
    }
    .safeAreaInset(edge: .bottom, spacing: 0) { composer }
    .onChange(of: showStop) { _, shown in if shown { stopAppeared = .now } }
    .onChange(of: typing) { _, _ in if followLatest { scrollPosition.scrollTo(edge: .bottom) } }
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

  @ViewBuilder
  private func statusLine(for snapshot: DispatchSnapshot) -> some View {
    if snapshot.isBusy {
      HStack(spacing: 8) {
        ProgressView().controlSize(.small)
        let base = snapshot.liveActivityText
        let stopText = client.stopNoticedChatId == id ? " · Stop requested" : ""
        let queuedText = snapshot.queued > 0 ? " · \(snapshot.queued) pending" : ""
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

  private var composer: some View {
    VStack(alignment: .leading, spacing: posture.isCompactHeight ? 5 : 8) {
      VoiceRecordingBar(voice: voice)

      if !draft.attachments.isEmpty {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack {
            ForEach(Array(draft.attachments.enumerated()), id: \.offset) { index, file in
              HStack(spacing: 6) {
                Button {
                  open(file)
                } label: {
                  Label(file.name, systemImage: file.mimeType.hasPrefix("image/") ? "photo" : "doc")
                    .lineLimit(1)
                }
                Button("Remove \(file.name)", systemImage: "xmark.circle.fill") {
                  var d = draft
                  d.attachments.remove(at: index)
                  client.updateDraft(id, d)
                }.labelStyle(.iconOnly).disabled(client.pending(id) != nil)
              }.font(.caption).padding(.horizontal, 10).padding(.vertical, 6).background(
                .quaternary, in: RoundedRectangle(cornerRadius: 10))
            }
          }
        }
      }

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
      } else if posture.isCompactHeight {
        // Single-row compact composer for Collapsed Landscape so vertical space goes to reading.
        HStack(alignment: .bottom, spacing: 6) {
          attachmentMenu(size: 36)
          TextField(
            busy ? "Steer active work…" : "Message \(chat?.agentDisplayName ?? "agent")",
            text: text, axis: .vertical
          )
          .lineLimit(1...3)
          .focused($typing)
          .disabled(client.pending(id) != nil)
          .padding(.horizontal, 10)
          .padding(.vertical, 7)
          .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 16))
          .accessibilityIdentifier("dispatch-message")

          micButton(size: 36)
          primaryActionButton(size: 36)
        }
      } else {
        TextField(
          busy ? "Steer active work…" : "Message \(chat?.agentDisplayName ?? "agent")",
          text: text, axis: .vertical
        )
        .lineLimit(1...6)
        .focused($typing)
        .disabled(client.pending(id) != nil)
        .accessibilityIdentifier("dispatch-message")

        HStack(spacing: 4) {
          attachmentMenu(size: 40)
          if preparing { ProgressView().controlSize(.small) }
          Spacer()
          Button("Expand message", systemImage: "arrow.up.left.and.arrow.down.right") {
            typing = false
            expanded = true
          }
          .labelStyle(.iconOnly)
          .frame(width: 40, height: 40)
          .disabled(client.pending(id) != nil)

          micButton(size: 40)
          primaryActionButton(size: 40)
        }
      }
    }
    .frame(maxWidth: 740)
    .padding(.horizontal, posture.isCompactHeight ? 12 : 16)
    .padding(.vertical, posture.isCompactHeight ? 6 : 10)
    .frame(maxWidth: .infinity)
    .background(.bar)
  }

  private func attachmentMenu(size: CGFloat) -> some View {
    Menu {
      Button("Photo Library", systemImage: "photo") { photos = true }
      Button("Choose Files", systemImage: "doc") { files = true }
    } label: {
      Image(systemName: "plus").frame(width: size, height: size)
    }
    .accessibilityLabel("Add attachment")
    .disabled(preparing || client.pending(id) != nil || chat?.capabilities?.attachments == false)
  }

  private func micButton(size: CGFloat) -> some View {
    Button {
      if voice.isActive {
        voice.stop()
      } else {
        let targetId = id
        voice.start { dictated in
          client.appendDictatedText(dictated, to: targetId)
        }
      }
    } label: {
      Image(systemName: voice.isActive ? "mic.fill" : "mic")
        .foregroundStyle(voice.isActive ? Color.accentColor : .primary)
        .frame(width: size, height: size)
    }
    .disabled(client.pending(id) != nil || readOnly)
    .accessibilityLabel(voice.isActive ? "Stop dictation" : "Dictate message")
    .accessibilityIdentifier("dispatch-mic")
  }

  @ViewBuilder
  private func primaryActionButton(size: CGFloat) -> some View {
    if showStop {
      Button {
        guard Date().timeIntervalSince(stopAppeared) >= 0.5 else { return }
        Task { await client.stop(id) }
      } label: {
        Image(systemName: "stop.fill")
          .frame(width: size, height: size)
          .foregroundStyle(Color(.systemBackground))
          .background(Color.primary, in: Circle())
      }
      .disabled(client.stopping.contains(id))
      .accessibilityLabel("Stop response")
      .accessibilityIdentifier("dispatch-stop")
    } else {
      Button(action: send) {
        Group {
          if client.sending.contains(id) {
            ProgressView().tint(.white)
          } else {
            Image(systemName: "arrow.up").fontWeight(.semibold)
          }
        }
        .frame(width: size, height: size)
        .foregroundStyle(canSend ? Color.white : Color.secondary)
        .background(canSend ? Color.accentColor : Color(.tertiarySystemFill), in: Circle())
      }
      .disabled(!canSend)
      .accessibilityLabel("Send message")
      .accessibilityIdentifier("dispatch-send")
      .keyboardShortcut(.return, modifiers: .command)
    }
  }

  private func send() {
    followLatest = true
    Task { await client.send(id) }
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
      MarkdownText(text: text).padding(.top, 8)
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

  private var authorIdentity: String {
    DispatchNames.authorAgent(chatAgent: chatAgent, author: message.author)
  }
  private var authorLabel: String {
    if message.isUser { return message.author ?? "You" }
    return message.author ?? DispatchNames.agentName(chatAgent)
  }

  var body: some View {
    VStack(alignment: message.isUser ? .trailing : .leading, spacing: 8) {
      if !continued {
        HStack(spacing: 7) {
          if message.isUser {
            Text(authorLabel).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            DispatchAvatarView(client: client, identity: "user", isUser: true, size: 22)
          } else {
            DispatchAvatarView(client: client, identity: authorIdentity, size: 22)
            Text(authorLabel).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
          }
        }
      }

      if message.background == true, let at = message.at {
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
        MarkdownText(text: commentary).foregroundStyle(.secondary)
      }
      if !message.text.isEmpty {
        if message.isUser {
          Text(message.text).textSelection(.enabled).padding(13).background(
            Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 18))
        } else {
          MarkdownText(text: message.text)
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
            Label(file.name, systemImage: "doc")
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
        HStack(spacing: 14) {
          ShareLink(item: message.text) {
            Label("Share response", systemImage: "square.and.arrow.up")
          }
          .labelStyle(.iconOnly)
          .foregroundStyle(.secondary)
          CopyTextButton(text: message.text, label: "Copy")
            .foregroundStyle(.secondary)
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: message.isUser ? .trailing : .leading)
    .accessibilityElement(children: .contain)
    .accessibilityLabel(authorLabel)
  }
}
