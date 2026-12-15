import SwiftUI

struct DispatchInspectorView: View {
  @ObservedObject var client: DispatchClient
  let chatId: String
  @Binding var tab: InspectorTab
  @Binding var focusedToolId: String?
  let onSelectChat: (String) -> Void
  let onOpenAttachment: (DispatchAttachment) -> Void
  let onOpenArtifact: (DispatchArtifact) -> Void
  let onClose: () -> Void

  @State private var errorsOnly = false
  @State private var toolGroupFilter: String? = nil
  @State private var toolSearch = ""

  private var snapshot: DispatchSnapshot? { client.snapshot(chatId) }
  private var chat: DispatchChat? { snapshot?.chat ?? client.chats.first { $0.id == chatId } }
  private var agentInfo: DispatchAgent? {
    guard let agentId = chat?.agent else { return nil }
    return client.agents.first { $0.id == agentId }
  }
  private var allTools: [DispatchTool] {
    (snapshot?.toolCalls ?? []).filter { $0.name != "request_status" }
  }
  private var requestStatusTools: [DispatchTool] {
    (snapshot?.toolCalls ?? []).filter { $0.name == "request_status" }
  }
  private var toolGroups: [(name: String, count: Int)] {
    var counts: [String: Int] = [:]
    for tool in allTools { counts[tool.filterGroup, default: 0] += 1 }
    return counts
      .map { ($0.key, $0.value) }
      .sorted { a, b in a.1 != b.1 ? a.1 > b.1 : a.0 < b.0 }
  }
  private var filteredTools: [DispatchTool] {
    let query = toolSearch.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return allTools.filter { tool in
      if errorsOnly && tool.status != "failed" { return false }
      if let group = toolGroupFilter, tool.filterGroup != group { return false }
      if !query.isEmpty {
        let haystack = "\(tool.name) \(tool.summaryTitle) \(tool.status)".lowercased()
        if !haystack.contains(query) { return false }
      }
      return true
    }
  }
  private var failedToolCount: Int { allTools.filter { $0.status == "failed" }.count }
  private var activeToolCount: Int { allTools.filter(\.isActive).count }

  private var runtimeInputs: [DispatchMessage] {
    (snapshot?.messages ?? []).filter(\.isRuntime)
  }
  private var thinkingEntries: [(id: String, title: String, text: String)] {
    var result: [(String, String, String)] = []
    var step = 0
    for message in snapshot?.messages ?? [] {
      if let thinking = message.thinking, !thinking.isEmpty {
        step += 1
        let clean = thinking.replacingOccurrences(of: "**", with: "")
          .trimmingCharacters(in: .whitespacesAndNewlines)
        let firstLine = clean.split(separator: "\n", maxSplits: 1).first.map(String.init) ?? ""
        let label = firstLine.count <= 44 && !firstLine.isEmpty ? "\(step). \(firstLine)" : "Step \(step)"
        result.append((message.id, label, thinking))
      }
    }
    if let live = snapshot?.partialThinking, !live.isEmpty {
      result.append(("partial-thinking", "Live thinking", live))
    }
    return result
  }
  private var detailEntries: [(id: String, details: DispatchReplyDetails)] {
    (snapshot?.messages ?? []).compactMap { message in
      guard let details = message.details else { return nil }
      return (message.id, details)
    }
  }
  private var allArtifacts: [DispatchArtifact] {
    (snapshot?.messages ?? []).flatMap { $0.artifacts ?? [] }
  }
  private var allAttachments: [DispatchAttachment] {
    (snapshot?.messages ?? []).flatMap { $0.attachments ?? [] }
  }

  var body: some View {
    VStack(spacing: 0) {
      header
      Divider()
      Picker("Inspector section", selection: $tab) {
        ForEach(InspectorTab.allCases) { item in
          Text(tabLabel(item)).tag(item)
        }
      }
      .pickerStyle(.segmented)
      .padding(.horizontal, 12)
      .padding(.vertical, 8)
      Divider()

      ScrollViewReader { proxy in
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 12) {
            switch tab {
            case .tools: toolsContent
            case .thinking: notesAndFilesContent
            case .info: runInfoContent
            }
          }
          .padding(12)
        }
        .onChange(of: focusedToolId) { _, target in
          guard let target else { return }
          tab = .tools
          errorsOnly = false
          toolGroupFilter = nil
          toolSearch = ""
          withAnimation { proxy.scrollTo(target, anchor: .top) }
        }
      }
    }
    .background(Color(.systemGroupedBackground))
    .onChange(of: chatId) { _, _ in
      errorsOnly = false
      toolGroupFilter = nil
      toolSearch = ""
    }
    .accessibilityIdentifier("dispatch-inspector")
  }

  private var header: some View {
    HStack(spacing: 8) {
      Label("Inspector", systemImage: "sidebar.right")
        .font(.subheadline.weight(.semibold))
      Spacer()
      Button("Close inspector", systemImage: "xmark.circle.fill", action: onClose)
        .labelStyle(.iconOnly)
        .foregroundStyle(.secondary)
        .accessibilityIdentifier("dispatch-inspector-close")
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 10)
    .background(.bar)
  }

  private func tabLabel(_ item: InspectorTab) -> String {
    switch item {
    case .tools:
      return allTools.isEmpty ? "Tools" : "Tools (\(allTools.count))"
    case .thinking:
      let count = thinkingEntries.count + allArtifacts.count + runtimeInputs.count + detailEntries.count
      return count == 0 ? "Notes" : "Notes (\(count))"
    case .info:
      return "Run"
    }
  }

  @ViewBuilder
  private var toolsContent: some View {
    if allTools.isEmpty && requestStatusTools.isEmpty {
      ContentUnavailableView(
        "No tool calls",
        systemImage: "terminal",
        description: Text("Commands, reads, and MCP calls appear here as the agent works."))
    } else {
      if allTools.count > 6 {
        HStack(spacing: 6) {
          Image(systemName: "magnifyingglass").font(.caption).foregroundStyle(.secondary)
          TextField("Filter \(allTools.count) tool calls…", text: $toolSearch)
            .font(.caption)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
          if !toolSearch.isEmpty {
            Button {
              toolSearch = ""
            } label: {
              Image(systemName: "xmark.circle.fill").font(.caption).foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
          }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 10))
      }

      if toolGroups.count > 1 || failedToolCount > 0 {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 6) {
            filterChip(
              title: "All (\(allTools.count))",
              selected: !errorsOnly && toolGroupFilter == nil,
              tint: .accentColor
            ) {
              errorsOnly = false
              toolGroupFilter = nil
            }
            if failedToolCount > 0 {
              filterChip(
                title: "Errors (\(failedToolCount))",
                selected: errorsOnly,
                tint: .red
              ) {
                errorsOnly.toggle()
                if errorsOnly { toolGroupFilter = nil }
              }
            }
            ForEach(toolGroups, id: \.name) { group in
              filterChip(
                title: "\(group.name) (\(group.count))",
                selected: !errorsOnly && toolGroupFilter == group.name,
                tint: .accentColor
              ) {
                errorsOnly = false
                toolGroupFilter = toolGroupFilter == group.name ? nil : group.name
              }
            }
          }
        }
      } else {
        Text(
          "\(allTools.count) \(allTools.count == 1 ? "call" : "calls")"
            + (activeToolCount > 0 ? " · \(activeToolCount) active" : "")
        )
        .font(.caption.weight(.medium))
        .foregroundStyle(.secondary)
      }

      if filteredTools.isEmpty {
        ContentUnavailableView(
          "No matching tool calls",
          systemImage: "line.3.horizontal.decrease.circle",
          description: Text("Clear the search or filter to see all \(allTools.count) calls."))
      } else {
        ForEach(filteredTools) { tool in
          InspectorCard {
            ToolDetailView(tool: tool, initiallyExpanded: focusedToolId == tool.id)
          }
          .id(tool.id)
        }
      }

      if !requestStatusTools.isEmpty {
        InspectorCard {
          DisclosureGroup("Request status (\(requestStatusTools.count))") {
            VStack(alignment: .leading, spacing: 10) {
              ForEach(requestStatusTools) { tool in
                ToolDetailView(tool: tool, initiallyExpanded: false)
              }
            }
            .padding(.top, 8)
          }
          .font(.subheadline.weight(.medium))
        }
      }
    }
  }

  private func filterChip(title: String, selected: Bool, tint: Color, action: @escaping () -> Void)
    -> some View
  {
    Button(action: action) {
      Text(title)
        .font(.caption.weight(.medium))
        .lineLimit(1)
        .padding(.horizontal, 9)
        .padding(.vertical, 5)
        .background(
          selected ? tint : Color(.secondarySystemGroupedBackground),
          in: Capsule())
        .foregroundStyle(selected ? Color.white : Color.primary)
    }
    .buttonStyle(.plain)
  }

  @ViewBuilder
  private var notesAndFilesContent: some View {
    if runtimeInputs.isEmpty && thinkingEntries.isEmpty && detailEntries.isEmpty
      && allArtifacts.isEmpty && allAttachments.isEmpty
    {
      ContentUnavailableView(
        "No notes or files",
        systemImage: "doc.text.magnifyingglass",
        description: Text("Task prompts, thinking summaries, and artifacts appear here."))
    } else {
      if !runtimeInputs.isEmpty {
        sectionHeader("Prompts & context", count: runtimeInputs.count)
        ForEach(runtimeInputs) { input in
          InspectorCard {
            TaskInputView(
              text: input.text,
              isCompaction: input.isCompaction,
              initiallyExpanded: !input.isCompaction)
          }
        }
      }

      if !allArtifacts.isEmpty {
        sectionHeader("Artifacts", count: allArtifacts.count)
        InspectorCard {
          VStack(alignment: .leading, spacing: 10) {
            ForEach(allArtifacts) { artifact in
              Button {
                onOpenArtifact(artifact)
              } label: {
                HStack(spacing: 10) {
                  Image(systemName: "arrow.down.doc.fill").foregroundStyle(.tint)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(artifact.name).font(.subheadline.weight(.medium)).lineLimit(1)
                    Text([artifact.mimeType, artifact.formattedSize].compactMap { $0 }.joined(separator: " · "))
                      .font(.caption)
                      .foregroundStyle(.secondary)
                  }
                  Spacer()
                  Image(systemName: "eye").font(.caption).foregroundStyle(.secondary)
                }
              }
              .disabled(chat?.capabilities?.artifacts == false)
            }
          }
        }
      }

      if !allAttachments.isEmpty {
        sectionHeader("Attachments", count: allAttachments.count)
        InspectorCard {
          VStack(alignment: .leading, spacing: 8) {
            ForEach(Array(allAttachments.enumerated()), id: \.offset) { _, file in
              Button {
                onOpenAttachment(file)
              } label: {
                Label(
                  file.name,
                  systemImage: file.mimeType.hasPrefix("image/") ? "photo" : "doc"
                )
                .font(.subheadline)
                .lineLimit(1)
              }
            }
          }
        }
      }

      if !detailEntries.isEmpty {
        sectionHeader("Supporting details", count: detailEntries.count)
        ForEach(detailEntries, id: \.id) { entry in
          InspectorCard {
            ReplyDetailsView(details: entry.details, initiallyExpanded: true)
          }
        }
      }

      if !thinkingEntries.isEmpty {
        sectionHeader("Thinking", count: thinkingEntries.count)
        ForEach(thinkingEntries, id: \.id) { item in
          InspectorCard {
            DisclosureGroup(item.title) {
              MarkdownText(text: item.text)
                .padding(.top, 8)
            }
            .font(.subheadline.weight(.medium))
          }
        }
      }
    }
  }

  @ViewBuilder
  private var runInfoContent: some View {
    if let chat {
      let currentTab = client.tab(for: chat)
      let reviewed = client.isReviewed(chat)
      let nextRun = client.nextUnreviewed(in: currentTab, after: chat.id)

      InspectorCard {
        VStack(alignment: .leading, spacing: 10) {
          HStack {
            Label(
              chat.isActive
                ? "In progress"
                : (reviewed ? "Reviewed" : "Needs review"),
              systemImage: chat.isActive
                ? "bolt.circle.fill"
                : (reviewed ? "checkmark.circle.fill" : "circle.badge.exclamationmark")
            )
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(chat.isActive ? .green : (reviewed ? .green : Color.accentColor))
            Spacer()
          }

          if !chat.isActive {
            ViewThatFits(in: .horizontal) {
              HStack(spacing: 8) {
                reviewToggleButton(chatId: chat.id, reviewed: reviewed, compact: true)
                if let next = nextRun, next.id != chat.id {
                  reviewAndNextButton(chatId: chat.id, nextId: next.id)
                }
              }
              VStack(spacing: 8) {
                if let next = nextRun, next.id != chat.id {
                  reviewAndNextButton(chatId: chat.id, nextId: next.id)
                }
                reviewToggleButton(chatId: chat.id, reviewed: reviewed, compact: false)
              }
            }
          }
        }
      }

      let parent = client.parent(of: chat)
      let workers = client.workers(of: chat.id)
      if parent != nil || !workers.isEmpty {
        sectionHeader("Hierarchy", count: workers.count + (parent == nil ? 0 : 1))
        InspectorCard {
          VStack(alignment: .leading, spacing: 10) {
            if let parent {
              Button {
                onSelectChat(parent.id)
              } label: {
                HStack(spacing: 8) {
                  Image(systemName: "arrow.up.left.circle.fill").foregroundStyle(.tint)
                  VStack(alignment: .leading, spacing: 2) {
                    Text("Parent conversation").font(.caption).foregroundStyle(.secondary)
                    Text(parent.displayTitle).font(.subheadline.weight(.medium)).lineLimit(1)
                  }
                  Spacer()
                  Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                }
              }
              .buttonStyle(.plain)
            }
            if !workers.isEmpty {
              if parent != nil { Divider() }
              Text("Workers (\(workers.count))").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
              ForEach(workers) { worker in
                Button {
                  onSelectChat(worker.id)
                } label: {
                  HStack(spacing: 8) {
                    DispatchAvatarView(client: client, identity: worker.agent, size: 22)
                    VStack(alignment: .leading, spacing: 2) {
                      Text(worker.displayTitle).font(.subheadline).lineLimit(1)
                      HStack(spacing: 4) {
                        ActivityDot(activity: worker.activity)
                        Text(worker.agentDisplayName).font(.caption).foregroundStyle(.secondary)
                      }
                    }
                    Spacer()
                    Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary)
                  }
                }
                .buttonStyle(.plain)
              }
            }
          }
        }
      }

      sectionHeader("Details", count: nil)
      InspectorCard {
        VStack(alignment: .leading, spacing: 8) {
          infoRow("Agent", value: "\(chat.agentDisplayName) (\(chat.agent))")
          if let modelBadge = agentInfo?.model?.badgeText {
            infoRow("Model", value: modelBadge)
          }
          infoRow("Type", value: chat.kindLabel)
          infoRow("ID", value: chat.id)
          if let schedule = chat.origin?.schedule, !schedule.isEmpty {
            infoRow("Schedule", value: schedule)
          }
          if chat.title != chat.displayTitle {
            infoRow("Raw title", value: chat.title)
          }
          if let nativeTitle = chat.nativeTitle, !nativeTitle.isEmpty, nativeTitle != chat.title {
            infoRow("Native title", value: nativeTitle)
          }
          if let transport = chat.transport, !transport.isEmpty {
            infoRow("Transport", value: transport)
          }
          if let source = chat.sourceLabel ?? chat.source, !source.isEmpty {
            infoRow("Source", value: source)
          }
          if let session = chat.session, !session.isEmpty {
            infoRow("Session", value: session)
          }
          if let created = chat.createdDate, created.timeIntervalSince1970 > 0 {
            infoRow("Started", value: created.formatted(date: .abbreviated, time: .shortened))
          }
          if let reason = snapshot?.readOnlyReason {
            infoRow("Access", value: reason)
          }
        }
      }
    }
  }

  private func sectionHeader(_ title: String, count: Int?) -> some View {
    HStack {
      Text(title.uppercased())
        .font(.caption.weight(.semibold))
        .foregroundStyle(.secondary)
      if let count {
        Text("\(count)")
          .font(.caption2.weight(.semibold))
          .foregroundStyle(.secondary)
          .padding(.horizontal, 6)
          .padding(.vertical, 1)
          .background(Color(.tertiarySystemFill), in: Capsule())
      }
      Spacer()
    }
  }

  private func reviewToggleButton(chatId: String, reviewed: Bool, compact: Bool) -> some View {
    Button {
      client.toggleReviewed(chatId)
    } label: {
      Label(
        reviewed ? "Unreviewed" : (compact ? "Reviewed" : "Mark reviewed"),
        systemImage: reviewed ? "arrow.uturn.backward" : "checkmark"
      )
      .lineLimit(1)
      .fixedSize(horizontal: compact, vertical: false)
      .frame(maxWidth: compact ? nil : .infinity)
    }
    .buttonStyle(.bordered)
    .controlSize(.small)
    .accessibilityIdentifier("inspector-toggle-reviewed")
  }

  private func reviewAndNextButton(chatId: String, nextId: String) -> some View {
    Button {
      client.markReviewed(chatId)
      onSelectChat(nextId)
    } label: {
      Label("Review & Next", systemImage: "arrow.right")
        .lineLimit(1)
        .fixedSize(horizontal: true, vertical: false)
        .frame(maxWidth: .infinity)
    }
    .buttonStyle(.borderedProminent)
    .controlSize(.small)
    .accessibilityIdentifier("inspector-review-next")
  }

  private func infoRow(_ label: String, value: String) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(label).font(.caption).foregroundStyle(.secondary)
      Text(value).font(.subheadline).textSelection(.enabled)
    }
  }
}

private struct InspectorCard<Content: View>: View {
  @ViewBuilder let content: () -> Content
  var body: some View {
    content()
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(12)
      .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 12))
  }
}
