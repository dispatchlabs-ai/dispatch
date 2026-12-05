import Foundation

enum DispatchNames {
  static func agentName(_ raw: String) -> String {
    let base = raw.split(separator: "~", maxSplits: 1).last.map(String.init) ?? raw
    let parts = base.split { $0 == "-" || $0 == "_" }.filter { !$0.isEmpty }
    guard !parts.isEmpty else { return base }
    return parts.map { segment in
      if segment.count <= 3, segment.allSatisfy({ $0.isLetter && $0.isUppercase }) {
        return String(segment)
      }
      return segment.prefix(1).uppercased() + segment.dropFirst()
    }.joined(separator: " ")
  }

  static func installationName(_ raw: String) -> String? {
    guard let idx = raw.firstIndex(of: "~") else { return nil }
    let prefix = String(raw[..<idx])
    return prefix.isEmpty ? nil : prefix
  }

  /// Native peer authors can be instance IDs (`assistant:2`); avatar art belongs to the role.
  static func authorAgent(chatAgent: String, author: String?) -> String {
    guard let author, !author.isEmpty else { return chatAgent }
    let role: String
    if let colon = author.lastIndex(of: ":"),
      let suffix = Int(author[author.index(after: colon)...]), suffix > 0
    {
      role = String(author[..<colon])
    } else {
      role = author
    }
    if role.lowercased() == agentName(chatAgent).lowercased() { return chatAgent }
    if role.contains("~") || !chatAgent.contains("~") { return role }
    if let installation = installationName(chatAgent) {
      return "\(installation)~\(role)"
    }
    return role
  }
}

enum DispatchDates {
  private static let withFractional: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
  }()
  private static let plain: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    return f
  }()

  static func parse(_ value: String) -> Date? {
    withFractional.date(from: value) ?? plain.date(from: value)
  }

  static func shortLabel(for iso: String, now: Date = .now) -> String {
    guard let date = parse(iso), date.timeIntervalSince1970 > 0 else { return "" }
    let calendar = Calendar.current
    if calendar.isDateInToday(date) || calendar.isDateInYesterday(date) {
      return date.formatted(date: .omitted, time: .shortened)
    }
    return date.formatted(.dateTime.month(.abbreviated).day())
  }

  static func messageTimestamp(_ epochMillis: Double) -> String {
    let date = Date(timeIntervalSince1970: epochMillis / 1000)
    if Calendar.current.isDateInToday(date) {
      return date.formatted(date: .omitted, time: .shortened)
    }
    return date.formatted(.dateTime.month(.abbreviated).day().hour().minute())
  }
}

struct DispatchCapabilities: Codable, Equatable {
  var create: Bool?
  var attachments: Bool?
  var artifacts: Bool?
}

struct DispatchAgent: Codable, Identifiable, Equatable {
  let id: String
  var description: String
  var capabilities: DispatchCapabilities?

  var displayName: String { DispatchNames.agentName(id) }
  var installation: String? { DispatchNames.installationName(id) }
}

struct DispatchCurrentUser: Codable, Equatable {
  var authenticated: Bool
  var handle: String?
  var userId: String?
  var name: String?
  var role: String?
  var authMode: String?
  var canSignOut: Bool?
}

struct DispatchSourceStatus: Codable, Identifiable, Equatable {
  let id: String
  let label: String
  var path: String?
  var issues: [String]
}

struct DispatchChat: Codable, Identifiable, Equatable {
  let id: String
  let agent: String
  var conversationId: Int?
  let title: String
  var nativeTitle: String?
  var source: String?
  let createdAt: String
  var sourceLabel: String?
  var session: String?
  var parentId: String?
  var transport: String?
  var activity: String?
  var addressable: Bool?
  var capabilities: DispatchCapabilities?
  var ownerUserId: String?
  var visibility: String?
  var participants: [String]?

  var displayTitle: String {
    title == "New chat" ? "New conversation" : title
  }
  var agentDisplayName: String { DispatchNames.agentName(agent) }
  var isActive: Bool { activity == "working" || activity == "waiting" }
  var createdDate: Date? { DispatchDates.parse(createdAt) }

  var searchableText: String {
    [
      title, nativeTitle ?? "", agent, agentDisplayName,
      source ?? "", sourceLabel ?? "", transport ?? "", session ?? "",
      id, conversationId.map(String.init) ?? "",
    ].joined(separator: " ").lowercased()
  }
}

struct DispatchAttachment: Codable, Equatable {
  var name: String
  var mimeType: String
  var data: String
}

struct DispatchArtifact: Codable, Identifiable, Equatable {
  let id: String
  let name: String
  let mimeType: String
  var size: Int?
  var sha256: String?
  var createdAt: String?

  var formattedSize: String? {
    guard let size else { return nil }
    return ByteCountFormatter.string(fromByteCount: Int64(size), countStyle: .file)
  }
}

struct DispatchReplyDetails: Codable, Equatable {
  let label: String
  let text: String
}

struct DispatchMessage: Codable, Identifiable, Equatable {
  let id: String
  let role: String
  let text: String
  var provenance: String?
  var at: Double?
  var thinking: String?
  var commentary: String?
  var error: String?
  var author: String?
  var userId: String?
  var background: Bool?
  var details: DispatchReplyDetails?
  var attachments: [DispatchAttachment]?
  var artifacts: [DispatchArtifact]?

  var isRuntime: Bool { provenance == "runtime" }
  var isUser: Bool { provenance == "user" || (provenance == nil && role == "user") }
  var isVisible: Bool {
    if isRuntime { return !text.isEmpty }
    if role == "toolResult" { return false }
    return !text.isEmpty
      || !(thinking ?? "").isEmpty
      || !(commentary ?? "").isEmpty
      || !(error ?? "").isEmpty
      || !(attachments ?? []).isEmpty
      || !(artifacts ?? []).isEmpty
  }
  var entryIdPrefix: String {
    id.split(separator: ":", maxSplits: 1).first.map(String.init) ?? id
  }
}

enum DispatchJSON: Codable, Equatable {
  case object([String: DispatchJSON])
  case array([DispatchJSON])
  case string(String)
  case number(Double)
  case bool(Bool)
  case null

  init(from decoder: Decoder) throws {
    let c = try decoder.singleValueContainer()
    if c.decodeNil() {
      self = .null
    } else if let v = try? c.decode(Bool.self) {
      self = .bool(v)
    } else if let v = try? c.decode(Double.self) {
      self = .number(v)
    } else if let v = try? c.decode(String.self) {
      self = .string(v)
    } else if let v = try? c.decode([String: DispatchJSON].self) {
      self = .object(v)
    } else {
      self = .array(try c.decode([DispatchJSON].self))
    }
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    switch self {
    case .object(let v): try c.encode(v)
    case .array(let v): try c.encode(v)
    case .string(let v): try c.encode(v)
    case .number(let v): try c.encode(v)
    case .bool(let v): try c.encode(v)
    case .null: try c.encodeNil()
    }
  }

  var text: String {
    if case .string(let text) = self { return text }
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    return (try? encoder.encode(self)).flatMap { String(data: $0, encoding: .utf8) } ?? ""
  }

  func stringField(_ key: String) -> String? {
    guard case .object(let dict) = self, case .string(let value) = dict[key] else { return nil }
    return value
  }
}

struct DispatchTool: Codable, Identifiable, Equatable {
  let id: String
  let name: String
  let status: String
  var callId: String?
  var turnId: String?
  var entryId: Int?
  var parentCallId: String?
  var afterMessageId: String?
  var input: DispatchJSON?
  var output: DispatchJSON?
  var details: DispatchJSON?
  var progress: DispatchJSON?

  var isActive: Bool { ["pending", "running", "waiting"].contains(status) }

  var summaryTitle: String {
    if name == "request_status" { return "Request status" }
    let detail =
      input?.stringField("command")
      ?? input?.stringField("path")
      ?? input?.stringField("query")
      ?? input?.stringField("url")
    if let detail, !detail.isEmpty {
      let line = detail.split(separator: "\n", maxSplits: 1).first.map(String.init) ?? detail
      return "\(name) · \(line)"
    }
    return name
  }

  var statusLabel: String {
    switch status {
    case "running": return "Running"
    case "pending", "waiting": return "Waiting"
    case "failed": return "Failed"
    case "cancelled": return "Cancelled"
    case "completed": return "Recorded"
    case "unavailable": return "No retained result"
    default: return status.capitalized
    }
  }
}

struct DispatchTurn: Codable, Equatable {
  let submissionId: Int
  var entryId: Int?
  let status: String
  var reason: String?

  var unansweredNote: String? {
    guard status == "unanswered" else { return nil }
    if reason == "aborted" { return "Stopped · this turn was not completed" }
    return "Not answered (\(reason ?? "interrupted"))"
  }
}

struct DispatchRetry: Codable, Equatable {
  let attempt: Int
  let at: Double
  let error: String
}

struct DispatchSnapshot: Codable, Equatable {
  let chat: DispatchChat
  let messages: [DispatchMessage]
  let running: Bool
  let queued: Int
  let partial: String
  var activity: String?
  var turns: [DispatchTurn]?
  var partialThinking: String?
  var tools: [String]?
  var error: String?
  var readOnly: String?
  var readOnlyReason: String?
  var observation: String?
  var toolCalls: [DispatchTool]?
  var demo: Bool?
  var background: Bool?
  var retry: DispatchRetry?

  var isBusy: Bool {
    running || background == true || queued > 0 || !(tools ?? []).isEmpty
  }

  var liveActivityText: String {
    if let observation, !observation.isEmpty { return observation }
    if let retry {
      let when = Date(timeIntervalSince1970: retry.at / 1000).formatted(
        date: .omitted, time: .shortened)
      return "Retry \(retry.attempt) scheduled for \(when)"
    }
    if let tools, !tools.isEmpty { return "Using \(tools.joined(separator: ", "))" }
    if background == true { return "Working…" }
    if running { return "Replying…" }
    if queued > 0 { return "Input pending" }
    return ""
  }

  var idleOutcomeText: String {
    guard let last = turns?.last, let note = last.unansweredNote else { return "" }
    return note
  }
}

struct DispatchDraft: Codable, Equatable {
  var text = ""
  var attachments: [DispatchAttachment] = []
  var isEmpty: Bool {
    text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && attachments.isEmpty
  }
}

struct DispatchPending: Codable, Equatable {
  let requestId: String
  let draft: DispatchDraft
  var uncertain = false
}

struct DispatchCreation: Codable, Equatable {
  let agent: String
  let key: String
}

enum SidebarTab: String, CaseIterable, Identifiable {
  case chats
  case runs
  var id: String { rawValue }
  var title: String { self == .chats ? "Chats" : "Runs" }
}

enum SidebarStatusFilter: String, CaseIterable, Identifiable {
  case all
  case active
  case unreviewed
  case unanswered
  var id: String { rawValue }
  var title: String {
    switch self {
    case .all: return "All"
    case .active: return "Active"
    case .unreviewed: return "Unreviewed"
    case .unanswered: return "Stopped"
    }
  }
}

enum InspectorTab: String, CaseIterable, Identifiable {
  case tools
  case thinking
  case info
  var id: String { rawValue }
  var title: String {
    switch self {
    case .tools: return "Tools"
    case .thinking: return "Notes & Files"
    case .info: return "Run"
    }
  }
}

enum ConversationItem: Identifiable {
  case message(message: DispatchMessage, continued: Bool)
  case activity(turnId: String, calls: [DispatchTool])

  var id: String {
    switch self {
    case .message(let message, _): return "m-\(message.id)"
    case .activity(let turnId, _): return "a-\(turnId)"
    }
  }

  /// Mirrors Dispatch Web's transcript ordering: place each turn's tool group at its
  /// first non-`request_status` call, preserving native message order and author grouping.
  static func build(from snapshot: DispatchSnapshot) -> [ConversationItem] {
    var items: [ConversationItem] = []
    var byMessage: [String: [DispatchTool]] = [:]
    var unanchored: [DispatchTool] = []
    for call in snapshot.toolCalls ?? [] {
      if call.name == "request_status" { continue }
      if let after = call.afterMessageId, !after.isEmpty {
        byMessage[after, default: []].append(call)
      } else {
        unanchored.append(call)
      }
    }

    var turnIndex: [String: Int] = [:]
    func addCalls(_ calls: [DispatchTool]) {
      for call in calls {
        let key = call.turnId ?? call.afterMessageId ?? call.id
        if let idx = turnIndex[key], case .activity(let turnId, var existing) = items[idx] {
          existing.append(call)
          items[idx] = .activity(turnId: turnId, calls: existing)
        } else {
          turnIndex[key] = items.count
          items.append(.activity(turnId: key, calls: [call]))
        }
      }
    }

    var previousAuthor: String?
    for message in snapshot.messages {
      if message.isVisible {
        let authorKey: String
        if message.isUser {
          authorKey = "user:\(message.userId ?? "")"
        } else {
          authorKey = "agent:\(DispatchNames.authorAgent(chatAgent: snapshot.chat.agent, author: message.author))"
        }
        let continued = message.isRuntime ? !items.isEmpty : (authorKey == previousAuthor)
        items.append(.message(message: message, continued: continued))
        if !message.isRuntime { previousAuthor = authorKey }
      }
      if let calls = byMessage.removeValue(forKey: message.id) {
        addCalls(calls)
      }
    }
    for (_, calls) in byMessage.sorted(by: { $0.key < $1.key }) { addCalls(calls) }
    if !unanchored.isEmpty { addCalls(unanchored) }
    return items
  }
}
