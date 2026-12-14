import SwiftUI

struct DispatchSidebarView: View {
  @ObservedObject var client: DispatchClient
  @Binding var selectedId: String?
  @Binding var tab: SidebarTab
  @Binding var userPickedTab: Bool
  @Binding var agentFilter: String?
  @Binding var statusFilter: SidebarStatusFilter
  @Binding var search: String
  @Binding var expandedParents: Set<String>
  let compact: Bool
  let highlightSelection: Bool
  let onSelect: (String) -> Void
  let onNewChat: () -> Void
  let onNewVoice: (() -> Void)?
  let onSettings: () -> Void

  @State private var historyLimit = 60
  private let pageSize = 60

  private struct SidebarModel {
    let byId: [String: DispatchChat]
    let children: [String: [DispatchChat]]
    let tops: [SidebarTab: [DispatchChat]]
  }

  private var model: SidebarModel {
    let byId = client.chatsById
    var children: [String: [DispatchChat]] = [:]
    var tops: [SidebarTab: [DispatchChat]] = [.chats: [], .runs: []]
    for chat in client.chats.sorted(by: DispatchClient.newestFirst) {
      if let pid = chat.parentId, byId[pid] != nil {
        children[pid, default: []].append(chat)
      } else {
        tops[client.tab(for: chat, byId: byId), default: []].append(chat)
      }
    }
    return SidebarModel(byId: byId, children: children, tops: tops)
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
    let m = model
    let query = search.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let tabRows = (m.tops[tab] ?? []).filter(matchesFilters)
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
        .filter { $0.searchableText.contains(query) && matchesFilters($0) }
        .sorted(by: DispatchClient.newestFirst)
    let unreviewedInRuns = client.unreviewedCount(in: .runs)
    let unreviewedInCurrent = tabRows.filter { client.needsReview($0) }

    VStack(spacing: 0) {
      sidebarControls(
        activeChats: activeCount(for: .chats, in: m),
        activeRuns: activeCount(for: .runs, in: m),
        unreviewedRuns: unreviewedInRuns,
        unreviewedCurrent: unreviewedInCurrent
      )
      if let onNewVoice, query.isEmpty, tab == .chats {
        Button(action: onNewVoice) {
          Label("New voice chat", systemImage: "waveform")
            .font(.subheadline.weight(.semibold))
            .frame(maxWidth: .infinity, minHeight: 42)
            .background(Color.accentColor.opacity(0.1), in: Capsule())
        }
        .accessibilityIdentifier("dispatch-new-voice")
        .padding(.horizontal, 14)
        .padding(.bottom, 10)
        .disabled(!client.connected || client.creating || client.agents.isEmpty)
      }
      Divider()

      List {
        if !client.connected {
          DispatchConnectionStatus(client: client, signIn: onSettings)
            .listRowSeparator(.hidden)
        }

        if let creation = client.pendingCreation {
          Button {
            Task {
              do {
                let id = try await client.create(agent: creation.agent, retry: creation)
                onSelect(id)
              } catch { client.error = error.localizedDescription }
            }
          } label: {
            Label(
              "Finish opening chat with \(DispatchNames.agentName(creation.agent))",
              systemImage: "arrow.clockwise")
          }
          .disabled(client.creating || !client.connected)
        }

        if !query.isEmpty {
          if !searchResults.isEmpty {
            Section("Results (\(searchResults.count))") {
              ForEach(searchResults.prefix(historyLimit)) { chat in
                let parent = chat.parentId.flatMap { m.byId[$0] }
                sidebarRow(
                  chat, workers: [], nested: false,
                  context: parent.map { "worker of \($0.displayTitle)" })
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
            if agentFilter != nil || statusFilter != .all {
              ContentUnavailableView {
                Label("No matching \(tab.title.lowercased())", systemImage: "line.3.horizontal.decrease.circle")
              } actions: {
                Button("Clear filters") {
                  agentFilter = nil
                  statusFilter = .all
                }
                .buttonStyle(.bordered)
              }
              .listRowSeparator(.hidden)
            } else {
              ContentUnavailableView(
                tab == .chats ? "No chats yet" : "No runs yet",
                systemImage: tab == .chats ? "bubble.left" : "bolt.horizontal.circle",
                description: Text(
                  tab == .chats
                    ? "Tap the compose button to start a conversation."
                    : "Scheduled and delegated agent work appears here.")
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

      Divider()
      sidebarFooter
    }
    .navigationTitle(compact ? "" : "Dispatch")
    .navigationBarTitleDisplayMode(.inline)
    .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .automatic), prompt: "Search…")
    .toolbar {
      ToolbarItem(placement: .topBarLeading) {
        Button("Settings", systemImage: "gearshape", action: onSettings)
          .accessibilityIdentifier("dispatch-settings")
      }
      ToolbarItem(placement: .topBarTrailing) {
        Button("New chat", systemImage: "square.and.pencil", action: onNewChat)
          .disabled(!client.connected || client.agents.isEmpty)
          .keyboardShortcut("n", modifiers: .command)
          .accessibilityIdentifier("dispatch-new-chat")
      }
    }
    .onChange(of: tab) { _, _ in historyLimit = pageSize }
    .onChange(of: search) { _, _ in historyLimit = pageSize }
  }

  @ViewBuilder
  private func sidebarControls(
    activeChats: Int,
    activeRuns: Int,
    unreviewedRuns: Int,
    unreviewedCurrent: [DispatchChat]
  ) -> some View {
    VStack(spacing: compact ? 6 : 8) {
      HStack(spacing: 4) {
        tabPill(.chats, activeCount: activeChats, unreviewedCount: 0)
        tabPill(.runs, activeCount: activeRuns, unreviewedCount: unreviewedRuns)
      }
      .padding(3)
      .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10))

      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 5) {
          Menu {
            Button {
              agentFilter = nil
            } label: {
              if agentFilter == nil {
                Label("All agents", systemImage: "checkmark")
              } else {
                Text("All agents")
              }
            }
            Divider()
            ForEach(availableAgentsForFilter) { agent in
              Button {
                agentFilter = agent.id
              } label: {
                let busy = client.chats.contains { $0.agent == agent.id && $0.isActive }
                let label = busy ? "\(agent.displayName) ●" : agent.displayName
                if agentFilter == agent.id {
                  Label(label, systemImage: "checkmark")
                } else {
                  Text(label)
                }
              }
            }
          } label: {
            HStack(spacing: 4) {
              Image(systemName: "person.2")
                .font(.caption2)
              Text(agentFilter.map(DispatchNames.agentName) ?? "Agents")
                .lineLimit(1)
              Image(systemName: "chevron.down")
                .font(.system(size: 9, weight: .semibold))
            }
            .font(.caption.weight(.medium))
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(
              agentFilter != nil ? Color.accentColor.opacity(0.16) : Color(.secondarySystemBackground),
              in: Capsule())
            .foregroundStyle(agentFilter != nil ? Color.accentColor : Color.primary)
          }
          .accessibilityIdentifier("dispatch-agent-filter")

          ForEach(SidebarStatusFilter.allCases) { filter in
            Button {
              statusFilter = filter
            } label: {
              Text(filter.title)
                .font(.caption.weight(.medium))
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(
                  statusFilter == filter ? Color.accentColor : Color(.secondarySystemBackground),
                  in: Capsule())
                .foregroundStyle(statusFilter == filter ? Color.white : Color.primary)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("dispatch-filter-\(filter.rawValue)")
          }
        }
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
    .padding(.vertical, compact ? 6 : 8)
  }

  private func tabPill(_ value: SidebarTab, activeCount: Int, unreviewedCount: Int) -> some View {
    let selected = tab == value
    return Button {
      userPickedTab = true
      tab = value
    } label: {
      HStack(spacing: 5) {
        Text(value.title)
          .font(.subheadline.weight(selected ? .semibold : .medium))
        if activeCount > 0 {
          Text("\(activeCount)")
            .font(.caption2.weight(.bold))
            .monospacedDigit()
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .background(Color.green.opacity(selected ? 0.24 : 0.18), in: Capsule())
            .foregroundStyle(.green)
        }
        if unreviewedCount > 0 && value == .runs {
          Text("\(unreviewedCount)")
            .font(.caption2.weight(.bold))
            .monospacedDigit()
            .padding(.horizontal, 5)
            .padding(.vertical, 1)
            .background(Color.accentColor.opacity(selected ? 0.2 : 0.14), in: Capsule())
            .foregroundStyle(Color.accentColor)
        }
      }
      .frame(maxWidth: .infinity)
      .padding(.vertical, 6)
      .background(
        selected ? Color(.systemBackground) : Color.clear,
        in: RoundedRectangle(cornerRadius: 7))
      .shadow(color: selected ? .black.opacity(0.06) : .clear, radius: 2, y: 1)
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier("dispatch-tab-\(value.rawValue)")
  }

  @ViewBuilder
  private func rowTree(_ chat: DispatchChat, model: SidebarModel) -> some View {
    let workers = model.children[chat.id] ?? []
    let expanded = expandedParents.contains(chat.id)
    sidebarRow(chat, workers: workers, nested: false, context: nil)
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
    context: String?
  ) -> some View {
    let isSelected = highlightSelection && selectedId == chat.id
    let unreviewed = !nested && tab == .runs && client.needsReview(chat)
    let status = statusText(for: chat, context: context)
    let expanded = expandedParents.contains(chat.id)

    return HStack(spacing: 8) {
      Button {
        onSelect(chat.id)
      } label: {
        HStack(alignment: .top, spacing: compact ? 8 : 10) {
          ZStack(alignment: .topLeading) {
            DispatchAvatarView(client: client, identity: chat.agent, size: nested ? 22 : (compact ? 26 : 30))
            if unreviewed {
              Circle()
                .fill(Color.accentColor)
                .frame(width: 8, height: 8)
                .overlay(Circle().strokeBorder(Color(.systemBackground), lineWidth: 1.5))
                .offset(x: -2, y: -2)
            }
          }
          .padding(.top, 2)

          VStack(alignment: .leading, spacing: 3) {
            Text(chat.displayTitle)
              .font(nested ? .subheadline : .subheadline.weight(.semibold))
              .foregroundStyle(.primary)
              .lineLimit(nested ? 1 : 2)
              .multilineTextAlignment(.leading)

            HStack(spacing: 5) {
              ActivityDot(activity: chat.activity)
              if let icon = transportIcon(chat) {
                Image(systemName: icon)
                  .font(.caption2)
                  .foregroundStyle(.secondary)
              }
              Text([chat.agentDisplayName, status].filter { !$0.isEmpty }.joined(separator: " · "))
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            }
          }
          Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)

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
          .padding(.horizontal, 7)
          .padding(.vertical, 5)
          .background(Color(.tertiarySystemFill), in: Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(expanded ? "Hide" : "Show") \(workers.count) workers")
      }
    }
    .padding(.leading, nested ? 24 : 0)
    .padding(.vertical, compact ? 3 : 4)
    .padding(.horizontal, isSelected ? 6 : 0)
    .background(
      isSelected ? Color.accentColor.opacity(0.14) : Color.clear,
      in: RoundedRectangle(cornerRadius: 10))
    .listRowInsets(EdgeInsets(top: 3, leading: compact ? 8 : 12, bottom: 3, trailing: compact ? 8 : 12))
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

  private func statusText(for chat: DispatchChat, context: String?) -> String {
    if let context { return context }
    switch chat.activity {
    case "working": return "Working"
    case "waiting": return "Waiting"
    case "unanswered": return "Stopped"
    default: return DispatchDates.shortLabel(for: chat.createdAt)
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

  private var sidebarFooter: some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 6) {
        Circle()
          .fill(client.connected ? Color.green : Color.orange)
          .frame(width: 7, height: 7)
        Text(client.connected ? "Live" : (client.connecting ? "Connecting…" : "Offline"))
          .font(.caption.weight(.medium))
          .foregroundStyle(.secondary)
        if let label = client.currentUser?.name ?? client.currentUser?.handle, !label.isEmpty {
          Text("· \(label)")
            .font(.caption)
            .foregroundStyle(.tertiary)
            .lineLimit(1)
        }
        Spacer()
        if !client.connected {
          Button(client.needsSignIn ? "Sign in" : "Reconnect") {
            client.needsSignIn ? onSettings() : client.reconnect()
          }
          .font(.caption.weight(.semibold))
        }
      }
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
