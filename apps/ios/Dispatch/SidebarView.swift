import SwiftUI

struct DispatchSidebarView: View {
  @ObservedObject var client: DispatchClient
  let selectedId: String?
  @Binding var tab: SidebarTab
  @Binding var userPickedTab: Bool
  @Binding var agentFilter: String?
  @Binding var statusFilter: SidebarStatusFilter
  @Binding var search: String
  @Binding var expandedParents: Set<String>
  let compact: Bool
  let highlightSelection: Bool
  let onSelect: (String) -> Void
  let onSchedule: (DispatchSchedule) -> Void
  let onRecap: () -> Void
  let onOverview: () -> Void
  let onNewChat: () -> Void
  let onCompare: () -> Void
  let onOpenComparison: (DispatchComparison) -> Void
  let onNewVoice: (() -> Void)?
  let onSettings: () -> Void

  let selectedProject: String?
  let onProject: (String) -> Void
  let onNewProject: () -> Void

  @State private var showingSearch = false
  @FocusState private var searching: Bool
  @Environment(\.dynamicTypeSize) private var typeSize
  @State private var historyLimit = 60
  private let pageSize = 60

  private struct SidebarModel {
    let byId: [String: DispatchChat]
    let children: [String: [DispatchChat]]
    let tops: [SidebarTab: [DispatchChat]]
    let titleNumbers: [String: Int]
    let actions: [String: SidebarTab]
  }

  private var model: SidebarModel {
    let byId = client.chatsById
    let layout = client.sidebarLayout(byId)
    var children: [String: [DispatchChat]] = [:]
    var tops: [SidebarTab: [DispatchChat]] = [.chats: [], .runs: [], .archive: []]
    for chat in client.chats.sorted(by: DispatchClient.newestFirst) {
      if let pid = chat.parentId, byId[pid] != nil {
        children[pid, default: []].append(chat)
      } else {
        tops[layout.tabs[chat.id] ?? .archive, default: []].append(chat)
      }
    }
    let titles = Dictionary(grouping: tops[.chats] ?? []) { $0.displayTitle.lowercased() }
    var numbers: [String: Int] = [:]
    for group in titles.values where group.count > 1 {
      for (index, chat) in group.reversed().enumerated() { numbers[chat.id] = index + 1 }
    }
    let actions = layout.tabs.filter { !layout.protected.contains($0.key) }
    return SidebarModel(byId: byId, children: children, tops: tops, titleNumbers: numbers, actions: actions)
  }

  private func isCurrentActive(_ chat: DispatchChat, in target: SidebarTab) -> Bool {
    chat.isActive && (target == .runs || chat.addressable != false)
  }

  private func activeCount(for target: SidebarTab, in m: SidebarModel) -> Int {
    (m.tops[target] ?? []).filter { isCurrentActive($0, in: target) }.count
  }

  private func matchesFilters(_ chat: DispatchChat) -> Bool {
    if let agentFilter, chat.agent != agentFilter { return false }
    switch statusFilter {
    case .all: return true
    case .active: return chat.isActive
    case .unreviewed: return client.needsReview(chat)
    case .unanswered: return chat.activity == "unanswered"
    }
  }

  private func datedGroups(_ items: [DispatchChat]) -> [(title: String, chats: [DispatchChat])] {
    let calendar = Calendar.current
    var groups: [(title: String, chats: [DispatchChat])] = []
    for chat in items {
      let label: String
      if let date = chat.createdDate, date.timeIntervalSince1970 > 0 {
        if calendar.isDateInToday(date) {
          label = "Today"
        } else if calendar.isDateInYesterday(date) {
          label = "Yesterday"
        } else {
          label = "Earlier"
        }
      } else {
        label = "Earlier"
      }
      if groups.last?.title != label {
        groups.append((label, [chat]))
      } else {
        groups[groups.count - 1].chats.append(chat)
      }
    }
    return groups
  }

  private var availableAgentsForFilter: [DispatchAgent] {
    var seen: Set<String> = []
    var result: [DispatchAgent] = []
    for agent in client.agents where seen.insert(agent.id).inserted {
      result.append(agent)
    }
    for chat in client.chats where seen.insert(chat.agent).inserted {
      result.append(DispatchAgent(id: chat.agent, description: ""))
    }
    return result.sorted { $0.displayName.localizedCaseInsensitiveCompare($1.displayName) == .orderedAscending }
  }

  var body: some View {
    // Reevaluate idle chats even when the server has no new events.
    TimelineView(.everyMinute) { _ in sidebar }
  }

  private var sidebar: some View {
    let m = model
    let query = search.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let tabRows = (m.tops[tab] ?? []).filter(matchesFilters)
    let unreviewedInRuns = (m.tops[.runs] ?? []).filter { client.needsReview($0) }.count
    let unreviewedInCurrent = tabRows.filter { client.needsReview($0) }

    return VStack(spacing: 0) {
      sidebarHeader
      sidebarControls(
        hasArchive: m.tops[.archive]?.isEmpty == false,
        activeChats: activeCount(for: .chats, in: m),
        activeRuns: activeCount(for: .runs, in: m),
        unreviewedRuns: unreviewedInRuns,
        unreviewedCurrent: unreviewedInCurrent
      )

      if tab == .projects {
        ProjectsList(client: client, query: query, selected: selectedProject, open: { name in
          searching = false
          onProject(name)
        }, create: onNewProject)
      } else if tab == .schedules && query.isEmpty {
        SchedulesView(client: client, presentation: .list(onSchedule), chats: m.byId,
          open: onSelect, signIn: onSettings)
          .id(client.connectionID)
      } else {
        conversationList(m, query: query, tabRows: tabRows)
      }

      if client.sources.contains(where: { !$0.issues.isEmpty }) {
        sidebarIssues
      }
    }
    .toolbar(.hidden, for: .navigationBar)
    .onChange(of: tab) { _, _ in historyLimit = pageSize }
    .onChange(of: search) { _, _ in historyLimit = pageSize }
  }

  private func conversationList(
    _ m: SidebarModel, query: String, tabRows: [DispatchChat]
  ) -> some View {
    let activeRows = tabRows.filter { isCurrentActive($0, in: tab) }
    let historyRows = tabRows.filter { !isCurrentActive($0, in: tab) }
    let selectedRoot = selectedId.flatMap { m.byId[$0] }.map { client.rootChat(of: $0, byId: m.byId) }
    let selectedHistoryIndex = selectedRoot.flatMap { root in
      historyRows.firstIndex(where: { $0.id == root.id })
    } ?? -1
    let shownCount = max(historyLimit, selectedHistoryIndex + 1)
    let searchResults = query.isEmpty
      ? []
      : client.chats
        .filter { chat in
          matchesFilters(chat) && (chat.searchableText.contains(query)
            || client.tracking(chat).contains { $0.label.localizedCaseInsensitiveContains(query) })
        }
        .sorted(by: DispatchClient.newestFirst)
    return List {
      if !client.connected {
        DispatchConnectionStatus(client: client, signIn: onSettings)
          .listRowSeparator(.hidden)
      }

      if let creation = client.pendingCreation, !client.creating,
        selectedId != creation.key
      {
        ResumeChatCreation(client: client, creation: creation, onSelect: onSelect)
      }

      if !query.isEmpty {
        if !searchResults.isEmpty {
          Section("Results (\(searchResults.count))") {
            ForEach(searchResults.prefix(historyLimit)) { chat in
              let parent = chat.parentId.flatMap { m.byId[$0] }
              sidebarRow(
                chat, workers: [], nested: false,
                context: parent.map { "worker of \($0.displayTitle)" }, titleNumber: m.titleNumbers[chat.id],
                filingTab: m.actions[chat.id])
            }
          }
          if searchResults.count > historyLimit {
            showOlderButton
          }
        } else if client.connected {
          ContentUnavailableView.search(text: search)
            .listRowSeparator(.hidden)
        }
      } else {
        if !activeRows.isEmpty {
          Section {
            ForEach(activeRows) { chat in
              rowTree(chat, model: m)
            }
          } header: {
            HStack(spacing: 6) {
              Circle().fill(.green).frame(width: 6, height: 6)
              Text("Active (\(activeRows.count))")
            }
          }
        }

        ForEach(datedGroups(Array(historyRows.prefix(shownCount))), id: \.title) { group in
          Section(group.title) {
            ForEach(group.chats) { chat in
              rowTree(chat, model: m)
            }
          }
        }

        if historyRows.count > shownCount {
          showOlderButton
        }

        if client.connected && activeRows.isEmpty && historyRows.isEmpty {
          if filtered {
            ContentUnavailableView {
              Label("No matching \(tab.title.lowercased())", systemImage: "line.3.horizontal.decrease.circle")
            } actions: {
              Button("Clear filters", action: clearFilters)
              .buttonStyle(.bordered)
            }
            .listRowSeparator(.hidden)
          } else {
            ContentUnavailableView(
              tab == .archive ? "Archive is empty" : (tab == .chats ? "No open chats" : "No open runs"),
              systemImage: tab == .archive ? "archivebox" : (tab == .chats ? "bubble.left" : "bolt.horizontal.circle"),
              description: Text(emptyDescription)
            )
            .listRowSeparator(.hidden)
          }
        }
      }
    }
    .listStyle(.plain)
    .refreshable {
      do { try await client.refresh() } catch { client.error = error.localizedDescription }
    }
  }

  private var emptyDescription: String {
    if tab == .archive { return "Completed conversations appear here." }
    if client.focusedInbox {
      return "Active work and questions appear here. Find other conversations in Archive."
    }
    return tab == .chats ? "Tap + to start a conversation."
      : "Scheduled and delegated agent work appears here."
  }

  private var sidebarHeader: some View {
    HStack(spacing: 0) {
      Menu {
        if let user = client.currentUser?.name ?? client.currentUser?.handle {
          Text(user)
        }
        Button("Projects", systemImage: "folder") { chooseTab(.projects) }
        Button("Daily recap", systemImage: "doc.text", action: onRecap)
        if highlightSelection {
          Button("Overview", systemImage: "rectangle.grid.2x2", action: onOverview)
        }
        Button("Compare agents", systemImage: "rectangle.split.2x1", action: onCompare)
          .disabled(client.creating || !client.connected || client.creatableAgents.count < 2)
        if !client.comparisons.isEmpty {
          Menu("Saved pairs", systemImage: "square.stack") {
            ForEach(Array(client.comparisons.enumerated()), id: \.element.id) { index, pair in
              Button("\(pair.title) · #\(client.comparisons.count - index)") {
                onOpenComparison(pair)
              }
            }
          }
          .disabled(client.creating)
        }
        Divider()
        Button("Settings", systemImage: "gearshape", action: onSettings)
          .accessibilityIdentifier("dispatch-settings")
      } label: {
        HStack(spacing: 6) {
          ViewThatFits(in: .horizontal) {
            Text("Dispatch").font(.headline).fixedSize()
            Image(systemName: "line.3.horizontal")
          }
          Image(systemName: "chevron.down").font(.caption.bold()).foregroundStyle(.secondary)
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
      }

      .accessibilityLabel("Dispatch")
      Spacer(minLength: 0)
      Button {
        if searchVisible {
          search = ""
          showingSearch = false
        } else {
          showingSearch = true
        }
      } label: {
        Image(systemName: searchVisible ? "xmark" : "magnifyingglass")
          .actionIcon()
      }
      .accessibilityLabel(searchVisible ? "Close search" : "Search")
      .keyboardShortcut("f", modifiers: .command)
      if let onNewVoice, tab == .chats {
        Button(action: onNewVoice) {
          Image(systemName: "waveform").actionIcon()
        }
        .accessibilityLabel("New voice chat")
        .accessibilityIdentifier("dispatch-new-voice")
        .disabled(!client.connected || client.creating || client.creatableAgents.isEmpty)
      }
      Button {
        searching = false
        showingSearch = false
        if tab == .projects { onNewProject() } else { onNewChat() }
      } label: {
        Image(systemName: "plus")
          .actionIcon(.title3.weight(.medium))
          .background(Color(.secondarySystemBackground), in: Circle())
      }
      .accessibilityLabel(tab == .projects ? "New project" : "New chat")
      .disabled(tab == .projects ? client.workError != nil
        : client.creating || (client.creatableAgents.isEmpty && !client.hasNewDraft))
      .keyboardShortcut("n", modifiers: .command)
      .accessibilityIdentifier(tab == .projects ? "dispatch-new-project" : "dispatch-new-chat")
    }
    .buttonStyle(.plain)
    .foregroundStyle(.primary)
    .padding(.leading, 16)
    .padding(.trailing, compact ? 8 : 12)
    .padding(.top, compact ? 2 : 8)
  }

  private var searchVisible: Bool { showingSearch || !search.isEmpty }
  private var filtered: Bool { agentFilter != nil || statusFilter != .all }

  private func clearFilters() {
    agentFilter = nil
    statusFilter = .all
  }

  private var filterMenu: some View {
    Menu {
      Toggle("Active work and questions", isOn: Binding(
        get: { client.focusedInbox }, set: client.setFocusedInbox))
      Divider()
      Picker("Agent", selection: $agentFilter) {
        Text("All agents").tag(nil as String?)
        ForEach(availableAgentsForFilter) { agent in
          let busy = client.chats.contains { $0.agent == agent.id && $0.isActive }
          Text(busy ? "\(agent.displayName) ●" : agent.displayName).tag(Optional(agent.id))
        }
      }
      .pickerStyle(.menu)
      .accessibilityIdentifier("dispatch-agent-filter")
      Picker("Status", selection: $statusFilter) {
        ForEach(SidebarStatusFilter.allCases) { filter in
          Text(filter.title).tag(filter)
            .accessibilityIdentifier("dispatch-filter-\(filter.rawValue)")
        }
      }
      .pickerStyle(.inline)
      if filtered {
        Button("Clear filters", systemImage: "xmark", action: clearFilters)
      }
    } label: {
      Image(systemName: filtered || client.focusedInbox ? "line.3.horizontal.decrease.circle.fill" : "line.3.horizontal.decrease")
        .foregroundStyle(filtered || client.focusedInbox ? Color.accentColor : .secondary)
        .actionIcon()
    }
    .accessibilityLabel("Filter inbox")
    .accessibilityValue(client.focusedInbox ? "Active work and questions" : "All")
  }

  private func sidebarControls(
    hasArchive: Bool,
    activeChats: Int,
    activeRuns: Int,
    unreviewedRuns: Int,
    unreviewedCurrent: [DispatchChat]
  ) -> some View {
    VStack(spacing: 4) {
      if searchVisible {
        TextField(tab == .projects ? "Search projects and outcomes" : "Search chats and runs", text: $search)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
          .focused($searching)
          .onAppear { searching = showingSearch }
          .padding(.horizontal, 12)
          .frame(minHeight: 44)
          .background(Color(.secondarySystemBackground), in: Capsule())
      }
      HStack(spacing: 0) {
        ScrollViewReader { proxy in
          ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 2) {
              tabPill(.chats, activeCount: activeChats, unreviewedCount: 0)
              tabPill(.runs, activeCount: activeRuns, unreviewedCount: unreviewedRuns)
              tabPill(.projects, activeCount: 0, unreviewedCount: 0)
              tabPill(.schedules, activeCount: 0, unreviewedCount: 0)
              if tab == .archive || hasArchive {
                tabPill(.archive, activeCount: 0, unreviewedCount: 0)
              }
            }
            .font(.subheadline)
          }
          .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
          .onChange(of: tab, initial: true) { _, next in proxy.scrollTo(next) }
        }
        if showsFilter { filterMenu }
      }
      if filtered && showsFilter {
        Button(action: clearFilters) {
          HStack {
            Text([agentFilter.map(DispatchNames.agentName), statusFilter == .all ? nil : statusFilter.title]
              .compactMap { $0 }.joined(separator: " · ")).lineLimit(1)
            Image(systemName: "xmark.circle.fill")
          }.font(.subheadline)
        }
        .accessibilityHint("Clear filters")
      }

      if tab == .runs && !unreviewedCurrent.isEmpty {
        HStack(spacing: 8) {
          HStack(spacing: 5) {
            Circle().fill(Color.accentColor).frame(width: 7, height: 7)
            Text("\(unreviewedCurrent.count) left")
              .font(.caption.weight(.semibold))
              .foregroundStyle(.secondary)
              .monospacedDigit()
              .lineLimit(1)
              .fixedSize()
          }
          Spacer(minLength: 4)
          Button("Review next") {
            if let next = client.nextUnreviewed(
              in: .runs, after: selectedId, agentFilter: agentFilter)
            {
              onSelect(next.id)
            }
          }
          .font(.caption.weight(.semibold))
          .lineLimit(1)
          .fixedSize()
          .buttonStyle(.borderedProminent)
          .controlSize(.mini)
          .keyboardShortcut("]", modifiers: .command)
          .accessibilityIdentifier("dispatch-review-next")

          Menu {
            Button("Mark \(unreviewedCurrent.count) visible reviewed", systemImage: "checkmark.circle") {
              client.markAllReviewed(unreviewedCurrent.map(\.id))
            }
          } label: {
            Image(systemName: "ellipsis.circle")
              .font(.subheadline)
              .foregroundStyle(.secondary)
          }
          .accessibilityLabel("Review actions")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(Color.accentColor.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
      }
    }
    .padding(.horizontal, compact ? 8 : 12)
    .padding(.top, compact ? 0 : 6)
  }

  private var showsFilter: Bool { tab != .projects && (tab != .schedules || searchVisible) }

  private func chooseTab(_ value: SidebarTab) {
    userPickedTab = true
    tab = value
    search = ""
    showingSearch = false
  }

  private func tabPill(_ value: SidebarTab, activeCount: Int, unreviewedCount: Int) -> some View {
    let selected = tab == value
    return Button {
      chooseTab(value)
    } label: {
      HStack(spacing: 5) {
        Text(value.title)
        if activeCount > 0 {
          Text("\(activeCount)").font(.caption.bold()).foregroundStyle(.green)
            .accessibilityLabel("\(activeCount) active")
        }
        if unreviewedCount > 0 {
          Text("\(unreviewedCount)").font(.caption).monospacedDigit()
            .accessibilityLabel("\(unreviewedCount) to review")
        }
      }
      .foregroundStyle(selected ? Color.primary : .secondary)
      .padding(.horizontal, highlightSelection ? 6 : 9)
      .frame(minHeight: 40)
      .background(selected ? Color(.secondarySystemBackground) : .clear, in: Capsule())
      .frame(minHeight: 44)
      .contentShape(Rectangle())
    }
    .accessibilityAddTraits(selected ? .isSelected : [])
    .buttonStyle(.plain)
    .accessibilityIdentifier("dispatch-tab-\(value.rawValue)")
    .id(value)
  }

  @ViewBuilder
  private func rowTree(_ chat: DispatchChat, model: SidebarModel) -> some View {
    let workers = model.children[chat.id] ?? []
    let expanded = expandedParents.contains(chat.id)
    sidebarRow(chat, workers: workers, nested: false, context: nil,
      titleNumber: model.titleNumbers[chat.id], filingTab: model.actions[chat.id])
    if expanded && !workers.isEmpty {
      ForEach(workers) { worker in
        sidebarRow(worker, workers: model.children[worker.id] ?? [], nested: true, context: nil)
      }
    }
  }

  private func sidebarRow(
    _ chat: DispatchChat,
    workers: [DispatchChat],
    nested: Bool,
    context: String?,
    titleNumber: Int? = nil,
    filingTab: SidebarTab? = nil
  ) -> some View {
    let isSelected = highlightSelection && selectedId == chat.id
    let unreviewed = !nested && tab == .runs && client.needsReview(chat)
    let tracked = client.tracking(chat).first
    let mixedList = tab == .archive || !search.isEmpty
    let status = statusText(for: chat, context: context)
    let expanded = expandedParents.contains(chat.id)
    let showDetails = tab != .chats || nested || titleNumber != nil || chat.inbox == "needs_input"
      || chat.inbox == "blocked" || !search.isEmpty || client.focusedInbox
    let agent = titleNumber.map { "\(chat.agentDisplayName) · #\($0)" } ?? chat.agentDisplayName
    let detail = mixedList
      ? [chat.kindLabel, chat.startLabel, agent, status].compactMap { $0 }.joined(separator: " · ")
      : "\(agent) · \(status ?? DispatchDates.shortLabel(for: chat.createdAt))"
    return HStack(spacing: 4) {
      Button {
        searching = false
        onSelect(chat.id)
      } label: {
        HStack(spacing: 8) {
          if unreviewed {
            Circle().fill(Color.accentColor).frame(width: 7, height: 7)
          }
          VStack(alignment: .leading, spacing: 3) {
            Text(chat.displayTitle)
              .font(nested ? .subheadline : .body)
              .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
              .multilineTextAlignment(.leading)
            if let tracked {
              Label(tracked.label, systemImage: "scope")
                .font(.caption).foregroundStyle(.secondary).lineLimit(1)
            }
            if showDetails {
              HStack(spacing: 5) {
                if let icon = transportIcon(chat) { Image(systemName: icon) }
                Text(detail)
                  .lineLimit(mixedList ? nil : 1)
                  .multilineTextAlignment(.leading)
                  .fixedSize(horizontal: false, vertical: true)
              }
              .font(.caption)
              .foregroundStyle(.secondary)
            }
          }
          Spacer(minLength: 0)
          if chat.isActive {
            ProgressView().controlSize(.small)
          } else if chat.activity == "unanswered" {
            Image(systemName: "stop.circle").foregroundStyle(.secondary)
          }
        }
        .padding(.leading, 12)
        .padding(.trailing, workers.isEmpty ? 12 : 0)
        .frame(maxWidth: .infinity, minHeight: showDetails ? 54 : 46, alignment: .leading)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel([chat.displayTitle, tracked?.label, detail].compactMap { $0 }.joined(separator: ", "))
      .accessibilityAddTraits(isSelected ? .isSelected : [])

      if !workers.isEmpty && context == nil {
        Button {
          if expanded {
            expandedParents.remove(chat.id)
          } else {
            expandedParents.insert(chat.id)
          }
        } label: {
          HStack(spacing: 2) {
            Text("\(workers.count)")
              .font(.caption2.weight(.semibold))
              .monospacedDigit()
            Image(systemName: expanded ? "chevron.down" : "chevron.right")
              .font(.system(size: 10, weight: .semibold))
          }
          .foregroundStyle(.secondary)
          .frame(minWidth: 44, minHeight: 44)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(expanded ? "Hide" : "Show") \(workers.count) workers")
      }
    }
    .padding(.leading, nested ? 24 : 0)
    .background(
      isSelected ? Color(.secondarySystemBackground) : Color.clear,
      in: RoundedRectangle(cornerRadius: DispatchStyle.radius))
    .listRowSeparator(.hidden)
    .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 2, trailing: 8))
    .swipeActions(edge: .trailing, allowsFullSwipe: true) {
      if let filingTab {
        let archive = filingTab != .archive
        Button {
          withAnimation {
            guard client.setArchived(archive, for: chat) else { return }
            if let selectedId, selectedId == chat.id || client.ancestors(of: selectedId).contains(chat.id) {
              onOverview()
            }
          }
        } label: {
          Label(archive ? "Archive" : "Restore", systemImage: archive ? "archivebox" : "tray.and.arrow.up")
        }
        .tint(archive ? .indigo : .blue)
      }
    }
    .swipeActions(edge: .leading, allowsFullSwipe: true) {
      if !chat.isActive {
        let reviewed = client.isReviewed(chat)
        Button {
          client.toggleReviewed(chat.id)
        } label: {
          Label(
            reviewed ? "Unreviewed" : "Reviewed",
            systemImage: reviewed ? "circle.badge.exclamationmark" : "checkmark.circle")
        }
        .tint(reviewed ? .orange : .green)
      }
    }
    .accessibilityIdentifier("dispatch-chat-\(chat.id)")
  }

  private func statusText(for chat: DispatchChat, context: String?) -> String? {
    if let context { return context }
    if chat.inbox == "needs_input" { return "Needs input" }
    if !client.pendingVoice(chat.id).isEmpty { return "Voice request pending" }
    if client.pending(chat.id) != nil { return "Send pending" }
    if !client.draft(chat.id).isEmpty { return "Draft" }
    if chat.inbox == "blocked" { return "Waiting" }
    switch chat.activity {
    case "working": return "Working"
    case "waiting": return "Waiting"
    case "unanswered": return "Unanswered"
    default: return nil
    }
  }

  private func transportIcon(_ chat: DispatchChat) -> String? {
    if chat.transport == "schedule" || chat.origin?.schedule != nil {
      return "calendar.badge.clock"
    }
    switch chat.transport {
    case "slack": return "number"
    case "cli": return "terminal"
    case "phone": return "iphone"
    case "email": return "envelope"
    case "google-chat": return "bubble.left.and.text.bubble.right"
    default: return nil
    }
  }

  private var showOlderButton: some View {
    Button("Show older") {
      historyLimit += pageSize
    }
    .font(.subheadline)
    .frame(maxWidth: .infinity)
    .listRowSeparator(.hidden)
  }

  private var sidebarIssues: some View {
    VStack(alignment: .leading, spacing: 4) {
      ForEach(client.sources.filter { !$0.issues.isEmpty }) { source in
        ForEach(source.issues, id: \.self) { issue in
          Text("\(source.label): \(issue)")
            .font(.caption2)
            .foregroundStyle(.orange)
            .lineLimit(2)
        }
      }
    }
    .padding(.horizontal, compact ? 10 : 14)
    .padding(.vertical, 8)
    .background(.bar)
  }
}
