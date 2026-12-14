import SwiftUI

/// Keep only the excerpt. A completed turn alone doesn't establish success.
private struct RecapItem: Identifiable {
  enum Kind { case report, question, quiet, working, missing, unavailable }

  let chat: DispatchChat
  let kind: Kind
  var excerpt = ""
  var id: String { chat.id }

  static func read(_ chat: DispatchChat, snapshot: DispatchSnapshot) -> Self? {
    if snapshot.isBusy || snapshot.chat.isActive {
      return Self(chat: chat, kind: .working)
    }
    if snapshot.messages.isEmpty && snapshot.error == nil && (snapshot.turns ?? []).isEmpty {
      return nil
    }
    guard (snapshot.error ?? "").isEmpty,
      snapshot.turns?.last.map({ $0.status == "done" }) ?? true,
      let message = snapshot.messages.last(where: { message in
        // A worker can acknowledge a request after the parent has posted its report.
        if message.role == "user" && message.provenance == "agent"
          && message.text.hasPrefix("Reply from agent instance ") { return false }
        return !message.isRuntime && message.isVisible
      }),
      message.role == "assistant", (message.error ?? "").isEmpty,
      (message.commentary ?? "").isEmpty, !message.text.isEmpty
    else { return Self(chat: chat, kind: .missing) }

    let text = excerpt(from: message.text)
    guard !text.isEmpty else { return Self(chat: chat, kind: .missing) }
    let lower = text.lowercased()
    let kind: Kind
    if ["please confirm", "need your approval", "awaiting your", "would you like me to",
        "need your decision", "please choose", "needs your attention"].contains(where: lower.contains) {
      kind = .question
    } else if text.count < 24 || ["no changes", "nothing new", "no new items", "all clear",
      "nothing to report", "no updates"].contains(where: lower.hasPrefix) {
      kind = .quiet
    } else {
      kind = .report
    }
    return Self(chat: chat, kind: kind, excerpt: text)
  }

  private static func excerpt(from reply: String) -> String {
    var lines = reply.prefix(1500).split(whereSeparator: \.isNewline)
      .map { $0.trimmingCharacters(in: .whitespaces) }
      .filter { !$0.isEmpty && !$0.hasPrefix("```") && !$0.hasPrefix("|") }
    if lines.count > 1 && lines[0].hasPrefix("#") { lines.removeFirst() }
    let raw = lines.prefix(3).map {
      $0.trimmingCharacters(in: CharacterSet(charactersIn: "# ")).replacingOccurrences(
        of: #"^[-*] "#, with: "", options: .regularExpression)
    }.joined(separator: " ")
    let rendered = try? AttributedString(markdown: raw, options: .init(
      interpretedSyntax: .inlineOnlyPreservingWhitespace, failurePolicy: .returnPartiallyParsedIfPossible))
    let text = rendered.map { String($0.characters) } ?? raw
    guard text.count > 200 else { return text }
    let prefix = text.prefix(200)
    return String(prefix.prefix(upTo: prefix.lastIndex(of: " ") ?? prefix.endIndex)) + "…"
  }
}

struct DailyRecapView: View {
  @ObservedObject var client: DispatchClient
  let open: (String) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var day = Date.now
  @State private var agent: String?
  @State private var items: [RecapItem] = []
  @State private var loading = true
  @State private var refresh = UUID()

  var body: some View {
    NavigationStack {
      List {
        HStack {
          DatePicker("Sessions started", selection: $day, in: ...Date.now, displayedComponents: .date)
            .labelsHidden()
          Spacer()
          Picker("Agent", selection: $agent) {
            Text("All agents").tag(String?.none)
            ForEach(client.agents) { choice in
              Text(choice.displayName).tag(Optional(choice.id))
            }
          }
          .labelsHidden()
          .pickerStyle(.menu)
        }
        .listRowInsets(EdgeInsets())
        .listRowBackground(Color.clear)
        if !client.connected {
          ContentUnavailableView("Connect to see reports", systemImage: "wifi.slash")
        } else {
          if loading {
            HStack {
              ProgressView()
              Text("Reading reports…").foregroundStyle(.secondary)
            }
          }
          reports(items.filter { agent == nil || $0.chat.agent == agent })
        }
      }
      .contentMargins(.top, 6, for: .scrollContent)
      .listSectionSpacing(12)
      .navigationTitle("Daily recap")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Close", systemImage: "xmark") { dismiss() }
        }
        ToolbarItem(placement: .primaryAction) {
          Button("Refresh", systemImage: "arrow.clockwise") { refresh = UUID() }
            .disabled(loading || !client.connected)
        }
      }
      .onChange(of: day) { refresh = UUID() }
      .onChange(of: client.connected) { refresh = UUID() }
      .task(id: refresh) { await load() }
    }
  }

  @ViewBuilder
  private func reports(_ rows: [RecapItem]) -> some View {
    let questions = rows.filter { $0.kind == .question }
    let highlights = highlights(in: rows)
    let shown = Set(highlights.map(\.id))
    let more = rows.filter { ($0.kind == .report || $0.kind == .quiet) && !shown.contains($0.id) }
    if rows.isEmpty && !loading {
      ContentUnavailableView("No sessions for this day", systemImage: "calendar")
    } else if !rows.isEmpty {
      if let first = questions.first {
        Section("For you") {
          row(first)
          group("More questions", Array(questions.dropFirst()))
        }
      }
      if !highlights.isEmpty {
        Section("Highlights") {
          ForEach(highlights) { row($0) }
        }
      }
      Section {
        group("Other updates", more)
        group("In progress", rows.filter { $0.kind == .working })
        group("No final report", rows.filter { $0.kind == .missing })
        group("Couldn’t load", rows.filter { $0.kind == .unavailable })
      } footer: {
        Text("From the latest agent replies in sessions started this day. Tap a title to see the full conversation.")
      }
    }
  }

  private func highlights(in rows: [RecapItem]) -> [RecapItem] {
    var schedules = Set<String>()
    var excerpts = Set<String>()
    return Array(rows.filter { item in
      guard item.kind == .report, excerpts.insert(item.excerpt).inserted else { return false }
      guard let schedule = item.chat.origin?.schedule else { return true }
      return schedules.insert(item.chat.agent + "/" + schedule).inserted
    }.prefix(3))
  }

  @ViewBuilder
  private func group(_ label: String, _ rows: [RecapItem]) -> some View {
    if !rows.isEmpty {
      DisclosureGroup("\(label) (\(rows.count))") {
        ForEach(rows) { row($0) }
      }
    }
  }

  private func row(_ item: RecapItem) -> some View {
    Button { open(item.id) } label: {
      HStack {
        VStack(alignment: .leading, spacing: 4) {
          ViewThatFits(in: .horizontal) {
            HStack {
              Text(item.chat.displayTitle).font(.headline).fixedSize()
              Spacer()
              attribution(item).fixedSize()
            }
            VStack(alignment: .leading, spacing: 2) {
              Text(item.chat.displayTitle).font(.headline).lineLimit(2)
              attribution(item)
            }
          }
          if !item.excerpt.isEmpty {
            Text(item.excerpt).font(.subheadline).lineLimit(3)
          }
        }
        Spacer()
        Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }

  private func attribution(_ item: RecapItem) -> some View {
    HStack(spacing: 4) {
      Text(item.chat.agentDisplayName)
      if let date = item.chat.createdDate {
        Text("·")
        Text(date, style: .time)
      }
    }
    .font(.caption)
    .foregroundStyle(.secondary)
  }

  private func load() async {
    items = []
    loading = true
    guard client.connected else { return }
    let sessions = client.chats.filter {
      guard let date = $0.createdDate else { return false }
      return Calendar.current.isDate(date, inSameDayAs: day)
    }.sorted(by: DispatchClient.newestFirst)
    let ids = Set(sessions.map(\.id))
    for chat in sessions {
      guard !Task.isCancelled else { return }
      if let parent = chat.parentId ?? chat.origin?.assignedBy, ids.contains(parent) { continue }
      if chat.isActive {
        items.append(RecapItem(chat: chat, kind: .working))
        continue
      }
      do {
        let snapshot = try await client.recapSnapshot(chat.id)
        guard !Task.isCancelled else { return }
        if let report = RecapItem.read(chat, snapshot: snapshot) { items.append(report) }
      } catch {
        guard !Task.isCancelled else { return }
        items.append(RecapItem(chat: chat, kind: .unavailable))
      }
    }
    loading = false
  }
}
