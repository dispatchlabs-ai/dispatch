import CryptoKit
import SwiftUI

struct ConversationWork: Codable {
  var items: [TrackedOutcome] = []
  var dismissed: Set<String> = []
  // Older accounts have only the project names attached to their outcomes.
  var projectLinks: [String: [ConversationRef]]?
  var briefs: [String: ProjectBrief]?

  var projects: [ConversationProject] {
    var groups = Dictionary(grouping: items, by: \.project)
    for (name, _) in projectLinks ?? [:] where groups[name] == nil { groups[name] = [] }
    for (name, _) in briefs ?? [:] where groups[name] == nil { groups[name] = [] }
    return groups.map { name, items in
      ConversationProject(id: name, items: items, links: projectLinks?[name] ?? [],
        brief: briefs?[name] ?? ProjectBrief())
    }.sorted {
      if $0.id.isEmpty || $1.id.isEmpty { return !$0.id.isEmpty }
      return $0.id.localizedStandardCompare($1.id) == .orderedAscending
    }
  }

  private static func file(for account: WebAccount) -> URL {
    URL.applicationSupportDirectory.appending(path: "Dispatch/\(account.storageKey).outcomes.json")
  }

  static func load(for account: WebAccount) throws -> Self {
    let url = file(for: account)
    guard FileManager.default.fileExists(atPath: url.path) else { return Self() }
    let work = try JSONDecoder().decode(Self.self, from: Data(contentsOf: url))
    guard work.projectLinks?.allSatisfy({ !$0.key.isEmpty && Set($0.value).count == $0.value.count }) != false,
      work.briefs?.allSatisfy({ !$0.key.isEmpty && $0.value.valid }) != false,
      Set(work.items.map(\.id)).count == work.items.count,
      work.items.allSatisfy({ item in
        Set(item.conversations).count == item.conversations.count &&
          Set(item.sources).count == item.sources.count && item.sources.allSatisfy {
            $0.url.scheme == "https" && $0.url.host != nil && $0.url.user == nil && $0.url.password == nil
          }
      }) else { throw DispatchFailure(message: "Check the saved outcomes and source links.") }
    return work
  }

  func save(for account: WebAccount) throws {
    let url = Self.file(for: account)
    try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
    try JSONEncoder().encode(self).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
  }
}

// A service can reuse an ID after a restore. Never bind local work by ID alone.
struct ConversationRef: Codable, Hashable {
  let id: String
  let createdAt: String

  init(_ chat: DispatchChat) {
    id = chat.id
    createdAt = chat.createdAt
  }

  func resolve(in index: [String: DispatchChat]) -> DispatchChat? {
    guard let chat = index[id], chat.createdAt == createdAt else { return nil }
    return chat
  }
}

struct TrackedOutcome: Codable, Identifiable, Hashable {
  struct Source: Codable, Hashable {
    let title: String
    let url: URL
  }

  var id = UUID()
  var title = ""
  var tracking = true
  var project = ""
  var notes = ""
  var conversations: [ConversationRef] = []
  var sources: [Source] = []

  var label: String { project.isEmpty ? title : "\(project) · \(title)" }
}

extension DispatchMessage {
  var isDialogue: Bool {
    !isRuntime && background != true && error == nil && !text.isEmpty
      && (isUser || role == "assistant")
  }

  var suggestedOutcome: String? {
    guard isDialogue, role == "assistant" else { return nil }
    let lines = text.split(whereSeparator: \.isNewline).suffix(2)
    guard lines.count == 2, lines.first?.trimmingCharacters(in: .whitespaces) == "**Suggested outcome**",
      let title = lines.last?.trimmingCharacters(in: .whitespaces), !title.isEmpty
    else { return nil }
    return title
  }
}

struct ConversationFork: Codable {
  let source: ConversationRef
  let agent: String
  let owner: String
  var destination: ConversationRef?
  var history: DispatchAttachment?
  private let digest: Data

  private struct Line: Codable {
    let role: String
    let text: String
  }

  init(from snapshot: DispatchSnapshot, through index: Int, owner: String, previous: Self?) throws {
    source = ConversationRef(snapshot.chat)
    agent = snapshot.chat.agent
    self.owner = owner
    let messages = snapshot.messages[...index]
    var lines: [Line] = []
    // Only inherit a prior fork's own verified transcript. Never copy user attachments.
    if let previous, previous.destination == source, previous.owner == owner,
      let file = messages.first(where: \.isUser)?.attachments?.first,
      let bytes = Data(base64Encoded: file.data), Data(SHA256.hash(data: bytes)) == previous.digest
    {
      lines = try JSONDecoder().decode([Line].self, from: bytes)
    }
    for message in messages where message.isDialogue {
      if message.isUser, let author = message.userId, author != owner { continue }
      lines.append(Line(role: message.isUser ? "user" : "assistant", text: message.text))
    }
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    let bytes = try encoder.encode(lines)
    digest = Data(SHA256.hash(data: bytes))
    history = DispatchAttachment(name: "Conversation history (background only).txt",
      mimeType: "text/plain", data: bytes.base64EncodedString())
  }
}

struct OutcomeEditor: View {
  @ObservedObject var client: DispatchClient
  @State var item: TrackedOutcome
  var suggestion: String?
  var onSave: ((TrackedOutcome) -> Void)?
  @Environment(\.dismiss) private var dismiss
  @State private var removing = false
  @State private var failed = false

  private var existing: Bool { client.work.items.contains { $0.id == item.id } }
  private var title: String {
    if existing { return item.tracking ? "Edit outcome" : "Edit suggestion" }
    return item.tracking ? "Track outcome" : "New suggestion"
  }

  var body: some View {
    NavigationStack {
      Form {
        Section("What would success look like?") {
          TextField("Describe the result", text: $item.title, axis: .vertical)
            .lineLimit(1...6)
        }
        Section("Project") {
          HStack {
            TextField("Optional", text: $item.project)
            let projects = client.work.projects.map(\.id).filter { !$0.isEmpty }
            if !projects.isEmpty {
              Menu {
                ForEach(projects, id: \.self) { name in
                  Button(name) { item.project = name }
                }
              } label: { Image(systemName: "chevron.up.chevron.down") }
              .accessibilityLabel("Choose a project")
            }
          }
        }
        Section("Context and progress") {
          TextField("Add context or a next step", text: $item.notes, axis: .vertical)
            .lineLimit(1...8)
        }
        Section {
          NavigationLink {
            ConversationPicker(client: client, selection: $item.conversations)
          } label: {
            LabeledContent("Chats and runs", value: String(item.conversations.count))
          }
          ForEach(item.sources, id: \.self) { source in
            Label("\(source.title) · \(source.url.host ?? "")", systemImage: "link")
              .font(.footnote).foregroundStyle(.secondary)
          }
        } footer: {
          Text("Saved on this iPhone for this account. Tracking won’t start any work.")
        }
        if existing {
          if item.tracking {
            Button("Stop tracking") {
              var suggestion = item
              suggestion.tracking = false
              if client.saveOutcome(suggestion) { dismiss() } else { failed = true }
            }
          }
          Button("Remove outcome", role: .destructive) { removing = true }
            .confirmationDialog("Remove this outcome and its notes? Chats and runs stay in place.",
              isPresented: $removing, titleVisibility: .visible) {
              Button("Remove outcome", role: .destructive) {
                if client.removeOutcome(item) { dismiss() } else { failed = true }
              }
            }
        }
      }
      .navigationTitle(title)
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
        ToolbarItem(placement: .confirmationAction) {
          Button(existing || !item.tracking ? "Save" : "Track") {
            item.title = item.title.trimmingCharacters(in: .whitespacesAndNewlines)
            item.project = item.project.trimmingCharacters(in: .whitespacesAndNewlines)
            if client.saveOutcome(item, accepting: suggestion) {
              onSave?(item)
              dismiss()
            } else { failed = true }
          }.disabled(item.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
      }
      .alert("Couldn’t save outcome", isPresented: $failed) {} message: { Text(client.error) }
    }
  }
}

private struct ConversationPicker: View {
  @ObservedObject var client: DispatchClient
  @Binding var selection: [ConversationRef]
  var fromOutcomes: Set<ConversationRef> = []
  @State private var query = ""
  @State private var kind = "All"

  var body: some View {
    let selected = Set(selection)
    let index = client.chatsById
    List {
      Picker("Show", selection: $kind) {
        Text("All").tag("All")
        Text("Chats").tag("Chat")
        Text("Runs").tag("Run")
      }.pickerStyle(.segmented)
      if !fromOutcomes.isEmpty {
        Section {
          ForEach(fromOutcomes.sorted(by: { $0.id < $1.id }), id: \.self) { ref in
            Label(ref.resolve(in: index)?.displayTitle ?? "Unavailable conversation", systemImage: "scope")
              .foregroundStyle(.secondary)
          }
        } header: {
          Text("From outcomes")
        } footer: {
          Text("To unlink these, edit the related outcome.")
        }
      }
      if !selection.isEmpty {
        Section("Linked") {
          ForEach(selection, id: \.self) { ref in
            Button {
              selection.removeAll { $0 == ref }
            } label: {
              Label(ref.resolve(in: index)?.displayTitle ?? "Unavailable conversation",
                systemImage: "checkmark.circle.fill")
            }
          }
        }
      }
      Section("Available") {
        ForEach(client.chats.filter {
          !selected.contains(ConversationRef($0)) && !fromOutcomes.contains(ConversationRef($0))
            && (kind == "All" || $0.kindLabel == kind)
            && (query.isEmpty || $0.searchableText.localizedCaseInsensitiveContains(query))
        }.sorted(by: DispatchClient.newestFirst)) { chat in
          Button {
            selection.append(ConversationRef(chat))
          } label: {
            Label { ConversationLabel(chat: chat) } icon: { Image(systemName: "circle") }
          }
        }
      }
    }
    .searchable(text: $query, prompt: "Title or agent")
    .navigationTitle("Chats and runs")
  }
}

struct ConversationLabel: View {
  let chat: DispatchChat
  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(chat.displayTitle).foregroundStyle(.primary).lineLimit(2)
      Text("\(chat.kindLabel) · \(chat.agentDisplayName) · \(chat.startLabel)")
        .font(.caption).foregroundStyle(.secondary)
    }
    .multilineTextAlignment(.leading)
  }
}

private struct OutcomeRow: View {
  let item: TrackedOutcome
  let linked: [DispatchChat]

  var body: some View {
    VStack(alignment: .leading, spacing: 5) {
      Text(item.title).fixedSize(horizontal: false, vertical: true)
      if !summary.isEmpty {
        Text(summary).font(DispatchStyle.metadata).foregroundStyle(DispatchStyle.secondary)
      }
    }
    .padding(.vertical, 3)
  }

  private var summary: String {
    let chats = linked.filter(\.isChat).count
    let runs = linked.count - chats
    var details: [String] = []
    if chats > 0 { details.append(chats == 1 ? "1 chat" : "\(chats) chats") }
    if runs > 0 { details.append(runs == 1 ? "1 run" : "\(runs) runs") }
    if !item.sources.isEmpty {
      details.append(item.sources.count == 1 ? "1 source" : "\(item.sources.count) sources")
    }
    return details.joined(separator: " · ")
  }
}

struct ConversationProject: Identifiable {
  let id: String
  let items: [TrackedOutcome]
  var links: [ConversationRef] = []
  var brief = ProjectBrief()

  var title: String { id.isEmpty ? "Individual outcomes" : id }
  var conversations: [ConversationRef] {
    var seen = Set<ConversationRef>()
    return (links + items.flatMap(\.conversations)).filter { seen.insert($0).inserted }
  }
  var sources: [TrackedOutcome.Source] {
    var seen = Set<URL>()
    return items.flatMap(\.sources).filter { seen.insert($0.url).inserted }
  }

  func summary(sessions: Int) -> String {
    let tracking = items.filter(\.tracking).count
    let suggested = items.count - tracking
    var parts: [String] = []
    if tracking > 0 { parts.append("\(tracking) tracked") }
    if suggested > 0 { parts.append("\(suggested) suggested") }
    let linked = sessions + brief.sessions.count
    if linked > 0 { parts.append(linked == 1 ? "1 session" : "\(linked) sessions") }
    return parts.isEmpty ? "No outcomes yet" : parts.joined(separator: " · ")
  }
}

struct ProjectRow: View {
  let project: ConversationProject
  let selected: Bool
  var index: [String: DispatchChat] = [:]

  var body: some View {
    HStack(spacing: DispatchStyle.gap) {
      VStack(alignment: .leading, spacing: 4) {
        Text(project.title).fixedSize(horizontal: false, vertical: true)
        if !project.brief.goal.isEmpty {
          Text(project.brief.goal).font(.subheadline).lineLimit(2).foregroundStyle(.secondary)
        }
        Text(project.summary(sessions: project.sessionRefs(in: index).count))
          .font(DispatchStyle.metadata).foregroundStyle(DispatchStyle.secondary)
      }
      Spacer(minLength: 0)
      Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
    }
    .multilineTextAlignment(.leading)
    .padding(.horizontal, DispatchStyle.inset)
    .padding(.vertical, 10)
    .frame(minHeight: DispatchStyle.actionSize)
    .background(selected ? DispatchStyle.surface : .clear, in: RoundedRectangle(cornerRadius: DispatchStyle.radius))
    .contentShape(Rectangle())
    .accessibilityAddTraits(selected ? .isSelected : [])
  }
}

struct ProjectsList: View {
  @ObservedObject var client: DispatchClient
  let query: String
  let selected: String?
  let open: (String) -> Void
  let create: () -> Void

  var body: some View {
    let index = client.chatsById
    let projects = client.work.projects.filter { project in
      query.isEmpty || project.title.localizedCaseInsensitiveContains(query)
        || project.brief.searchText.localizedCaseInsensitiveContains(query)
        || project.items.contains { item in
          item.title.localizedCaseInsensitiveContains(query) || item.notes.localizedCaseInsensitiveContains(query)
        }
        || project.sessionRefs(in: index).contains {
          $0.resolve(in: index)?.searchableText.localizedCaseInsensitiveContains(query) == true
        }
    }
    if let error = client.workError {
      ContentUnavailableView("Projects unavailable", systemImage: "exclamationmark.triangle",
        description: Text(error))
    } else if projects.isEmpty {
      if query.isEmpty {
        ContentUnavailableView {
          Label("No projects yet", systemImage: "folder")
        } actions: {
          Button("New project", action: create)
        }
      } else {
        ContentUnavailableView.search(text: query)
      }
    } else {
      List(projects) { project in
        Button { open(project.id) } label: {
          ProjectRow(project: project, selected: selected == project.id, index: index)
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets(top: 2, leading: 8, bottom: 2, trailing: 8))
        .listRowSeparator(.hidden)
      }
      .listStyle(.plain)
    }
  }
}

struct ProjectPage: View {
  @ObservedObject var client: DispatchClient
  let project: ConversationProject
  @Binding var selection: UUID?
  let singleColumn: Bool
  let back: () -> Void
  let open: (String) -> Void
  let rename: () -> Void
  let edit: (TrackedOutcome) -> Void
  @State private var failed = false
  @State private var confirmRemoval = false
  @State private var editingBrief = false
  @State private var requestingBrief = false
  @State private var note: SessionNote?
  @State private var managingLinks = false
  @State private var links: [ConversationRef] = []

  private var outcome: TrackedOutcome? { project.items.first { $0.id == selection } }

  var body: some View {
    let index = client.chatsById
    List {
      if let item = outcome {
        Section {
          Text(item.title).font(.headline)
          if !item.notes.isEmpty { Text(item.notes).textSelection(.enabled) }
          if item.tracking {
            Label("Tracking on this iPhone", systemImage: "scope").foregroundStyle(.secondary)
          } else {
            Button("Track outcome", systemImage: "scope") {
              var tracked = item
              tracked.tracking = true
              failed = !client.saveOutcome(tracked)
            }
          }
        }
      } else {
        Section {
          VStack(alignment: .leading, spacing: 3) {
            Text(project.title).font(.title2.bold()).fixedSize(horizontal: false, vertical: true)
            if !project.id.isEmpty {
              HStack {
                if !project.brief.isEmpty {
                  let label = project.brief.draft ? "Draft" : "Updated"
                  Text("\(label) · \(project.brief.updated.formatted(date: .abbreviated, time: .omitted))")
                    .font(DispatchStyle.metadata).foregroundStyle(.secondary)
                }
                Spacer()
                Button(project.brief.isEmpty ? "Write brief" : "Edit brief") { editingBrief = true }
                  .buttonStyle(.borderless)
              }
            }
          }
          .listRowInsets(EdgeInsets(top: 6, leading: 10, bottom: 6, trailing: 10))
          .listRowBackground(Color.clear)
        }
        if !project.id.isEmpty {
          Section {
            if let title = chatAction {
              Button(title, systemImage: "bubble.left") {
                if let key = client.beginProjectDraft(project.id) { open(key) } else { failed = true }
              }
              .disabled(!client.connected || client.currentUser?.userId == nil)
            } else {
              Text("Connect an agent that accepts project context to start a chat.").foregroundStyle(.secondary)
            }
            if !project.brief.isEmpty { BriefView(brief: project.brief) }
            Button("Ask for a brief update", systemImage: "bubble.left.and.text.bubble.right") {
              requestingBrief = true
            }
          }
          ProjectHistory(client: client, project: project, open: open,
            edit: { note = $0 }, manage: manageLinks)
          if !project.brief.decisions.isEmpty {
            Section {
              DisclosureGroup("Decisions") {
                Text(project.brief.decisions).textSelection(.enabled)
              }
            }
          }
        }
        outcomes(project.items.filter(\.tracking), heading: "Tracking", index: index)
        outcomes(project.items.filter { !$0.tracking }, heading: "Suggested", index: index)
        if project.items.isEmpty {
          Button("Add a suggestion", systemImage: "plus", action: add)
        }
      }
      let refs = outcome?.conversations ?? (project.id.isEmpty ? project.conversations : [])
      if !refs.isEmpty {
        Section("Chats and runs") {
          ForEach(refs, id: \.self) { ref in
            if let chat = ref.resolve(in: index) {
              Button { open(chat.id) } label: {
                HStack {
                  ConversationLabel(chat: chat)
                  Spacer()
                  Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
                }.contentShape(Rectangle())
              }.buttonStyle(.plain)
            } else {
              Text("Unavailable conversation").foregroundStyle(.secondary)
            }
          }
        }
      }
      let sources = outcome?.sources ?? project.sources
      if !sources.isEmpty {
        Section {
          DisclosureGroup("References · \(sources.count)") {
            ForEach(sources, id: \.self) { source in
              Link(destination: source.url) {
                VStack(alignment: .leading, spacing: 3) {
                  Text(source.title)
                  Text(source.url.host ?? "").font(DispatchStyle.metadata).foregroundStyle(.secondary)
                }
              }
            }
          }
        }
      }
    }
    .id(selection)
    .contentMargins(.top, 6, for: .scrollContent)
    .listSectionSpacing(14)
    .navigationTitle(outcome == nil ? "Projects" : project.title)
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      if singleColumn || outcome != nil {
        ToolbarItem(placement: .topBarLeading) {
          Button(outcome == nil ? "Projects" : "Back to project", systemImage: "chevron.left") {
            if outcome != nil { selection = nil } else { back() }
          }
        }
      }
      ToolbarItem(placement: .topBarTrailing) {
        if let item = outcome {
          Button("Edit") { edit(item) }
        } else {
          Menu {
            Button("Add suggestion", systemImage: "plus", action: add)
            if !project.id.isEmpty {
              Button("Edit brief", systemImage: "pencil") { editingBrief = true }
              Button("Ask for a brief update", systemImage: "bubble.left.and.text.bubble.right") {
                requestingBrief = true
              }
              Button("Add session note", systemImage: "note.text.badge.plus") { note = SessionNote() }
              Button("Link chats and runs", systemImage: "link", action: manageLinks)
              Button("Rename project", systemImage: "pencil", action: rename)
              if project.items.isEmpty && project.links.isEmpty && project.brief.isEmpty {
                Button("Remove project", systemImage: "trash", role: .destructive) { confirmRemoval = true }
              }
            }
          } label: { Image(systemName: "ellipsis") }
          .accessibilityLabel("Project actions")
          .confirmationDialog("Remove this empty project?", isPresented: $confirmRemoval) {
            Button("Remove project", role: .destructive) {
              failed = !client.removeEmptyProject(project.id)
            }
          }
        }
      }
    }
    .sheet(isPresented: $editingBrief) {
      BriefEditor(client: client, project: project, reviewing: false, brief: project.brief)
    }
    .sheet(item: $note) { item in
      SessionEditor(client: client, project: project, note: item)
    }
    .sheet(isPresented: $requestingBrief) {
      BriefRequest(client: client, project: project, open: open)
    }
    .sheet(isPresented: $managingLinks) {
      NavigationStack {
        ConversationPicker(client: client, selection: $links,
          fromOutcomes: Set(project.items.flatMap(\.conversations)).subtracting(links))
          .navigationBarTitleDisplayMode(.inline)
          .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Cancel") { managingLinks = false } }
            ToolbarItem(placement: .confirmationAction) {
              Button("Save") {
                managingLinks = false
                failed = !client.saveLinks(links, for: project.id)
              }
            }
          }
      }
    }
    .alert("Couldn’t save project", isPresented: $failed) {} message: { Text(client.error) }
  }

  private var chatAction: String? {
    if let key = client.projectDraftKey(project.id), !client.draft(key).isEmpty,
      let draft = client.projectDraft(for: key) {
      return "Resume draft with \(DispatchNames.agentName(draft.agent))"
    }
    return client.projectAgents.first.map { "Chat with \($0.displayName)" }
  }

  private func manageLinks() {
    links = project.links
    managingLinks = true
  }

  private func add() {
    edit(TrackedOutcome(tracking: false, project: project.id))
  }

  @ViewBuilder private func outcomes(
    _ items: [TrackedOutcome], heading: String, index: [String: DispatchChat]
  ) -> some View {
    if !items.isEmpty {
      Section(heading) {
        ForEach(items) { item in
          Button { selection = item.id } label: {
            HStack {
              OutcomeRow(item: item, linked: item.conversations.compactMap { $0.resolve(in: index) })
              Spacer(minLength: 4)
              Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
            }
            .frame(minHeight: DispatchStyle.actionSize)
            .contentShape(Rectangle())
          }.buttonStyle(.plain).multilineTextAlignment(.leading)
        }
      }
    }
  }
}
