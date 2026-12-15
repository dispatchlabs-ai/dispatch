import CryptoKit
import SwiftUI

struct ConversationWork: Codable {
  var items: [TrackedOutcome] = []
  var dismissed: Set<String> = []

  private static func file(for account: WebAccount) -> URL {
    URL.applicationSupportDirectory.appending(path: "Dispatch/\(account.storageKey).outcomes.json")
  }

  static func load(for account: WebAccount) throws -> Self {
    let url = file(for: account)
    guard FileManager.default.fileExists(atPath: url.path) else { return Self() }
    let work = try JSONDecoder().decode(Self.self, from: Data(contentsOf: url))
    guard Set(work.items.map(\.id)).count == work.items.count,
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

  var group: String { project.isEmpty ? "Individual outcomes" : project }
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
  @Environment(\.dismiss) private var dismiss
  @State private var removing = false
  @State private var failed = false

  private var existing: Bool { client.work.items.contains { $0.id == item.id } }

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
            let projects = Set(client.work.items.map(\.project)).subtracting([""]).sorted()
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
      .navigationTitle(existing ? (item.tracking ? "Edit outcome" : "Edit suggestion") : "Track outcome")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
        ToolbarItem(placement: .confirmationAction) {
          Button(existing ? "Save" : "Track") {
            item.title = item.title.trimmingCharacters(in: .whitespacesAndNewlines)
            item.project = item.project.trimmingCharacters(in: .whitespacesAndNewlines)
            if client.saveOutcome(item, accepting: suggestion) { dismiss() } else { failed = true }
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
          !selected.contains(ConversationRef($0)) && (kind == "All" || $0.kindLabel == kind)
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

private struct ConversationLabel: View {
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

struct OutcomesView: View {
  @ObservedObject var client: DispatchClient
  let open: (String) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var editor: TrackedOutcome?
  @State private var query = ""

  var body: some View {
    let index = client.chatsById
    let filtered = client.work.items.filter {
      query.isEmpty || $0.label.localizedCaseInsensitiveContains(query)
        || $0.notes.localizedCaseInsensitiveContains(query)
    }
    let groups = Dictionary(grouping: filtered, by: \.group)
    NavigationStack {
      List {
        ForEach(groups.keys.sorted(), id: \.self) { name in
          Section {
            ForEach(groups[name] ?? []) { item in
              NavigationLink(value: item.id) {
                OutcomeRow(item: item, linked: item.conversations.compactMap { $0.resolve(in: index) })
              }
            }
          } header: {
            Text(name).font(.headline).foregroundStyle(.primary).textCase(nil)
          }
        }
      }
      .overlay {
        if let error = client.workError {
          ContentUnavailableView("Outcomes unavailable", systemImage: "exclamationmark.triangle",
            description: Text(error))
        } else if client.work.items.isEmpty {
          ContentUnavailableView("No outcomes yet", systemImage: "scope",
            description: Text("When you know what you want, tap + or choose Track outcome in a conversation."))
        } else if filtered.isEmpty {
          ContentUnavailableView.search(text: query)
        }
      }
      .searchable(text: $query, prompt: "Projects and outcomes")
      .navigationTitle("Projects")
      .navigationBarTitleDisplayMode(.inline)
      .navigationDestination(for: UUID.self) { id in
        OutcomeDetail(client: client, id: id, edit: { editor = $0 }) { chat in
          dismiss()
          open(chat)
        }
      }
      .toolbar {
        ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } }
        ToolbarItem(placement: .primaryAction) {
          Button("Track outcome", systemImage: "plus") { editor = TrackedOutcome() }
        }
      }
      .sheet(item: $editor) { item in OutcomeEditor(client: client, item: item) }
    }
  }
}

private struct OutcomeRow: View {
  let item: TrackedOutcome
  let linked: [DispatchChat]

  var body: some View {
    VStack(alignment: .leading, spacing: 5) {
      Text(item.title).fixedSize(horizontal: false, vertical: true)
      HStack(spacing: 5) {
        Image(systemName: item.tracking ? "scope" : "lightbulb")
        Text(summary)
      }
      .font(DispatchStyle.metadata).foregroundStyle(DispatchStyle.secondary)
    }
    .padding(.vertical, 3)
  }

  private var summary: String {
    let chats = linked.filter(\.isChat).count
    let runs = linked.count - chats
    var details = [item.tracking ? "Tracking" : "Suggested"]
    if chats > 0 { details.append(chats == 1 ? "1 chat" : "\(chats) chats") }
    if runs > 0 { details.append(runs == 1 ? "1 run" : "\(runs) runs") }
    if !item.sources.isEmpty {
      details.append(item.sources.count == 1 ? "1 source" : "\(item.sources.count) sources")
    }
    return details.joined(separator: " · ")
  }
}

private struct OutcomeDetail: View {
  @ObservedObject var client: DispatchClient
  let id: UUID
  let edit: (TrackedOutcome) -> Void
  let open: (String) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var failed = false

  var body: some View {
    let item = client.work.items.first { $0.id == id }
    let index = client.chatsById
    List {
      if let item {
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
        if !item.conversations.isEmpty {
          Section("Chats and runs") {
            ForEach(item.conversations, id: \.self) { ref in
              if let chat = ref.resolve(in: index) {
                Button { open(chat.id) } label: { ConversationLabel(chat: chat) }
              } else {
                Text("Unavailable conversation").foregroundStyle(.secondary)
              }
            }
          }
        }
        if !item.sources.isEmpty {
          Section("Sources") {
            ForEach(item.sources, id: \.self) { source in
              Link(destination: source.url) {
                VStack(alignment: .leading) {
                  Text(source.title)
                  Text(source.url.host ?? "").font(.caption).foregroundStyle(.secondary)
                }
              }
            }
          }
        }
      }
    }
    .navigationTitle(item?.group ?? "Outcome")
    .navigationBarTitleDisplayMode(.inline)
    .toolbar {
      if let item { Button("Edit") { edit(item) } }
    }
    .alert("Couldn’t save outcome", isPresented: $failed) {} message: { Text(client.error) }
    .onChange(of: item == nil) { _, gone in if gone { dismiss() } }
  }
}
