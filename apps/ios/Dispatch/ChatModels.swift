import Foundation
import SwiftUI

enum DispatchAppearance: String, CaseIterable, Identifiable {
  case system
  case light
  case dark

  var id: String { rawValue }
  var title: String {
    switch self {
    case .system: return "System"
    case .light: return "Light"
    case .dark: return "Dark"
    }
  }
  var colorScheme: ColorScheme? {
    switch self {
    case .system: return nil
    case .light: return .light
    case .dark: return .dark
    }
  }
}

enum DispatchNames {
  static func agentName(_ raw: String) -> String {
    let base = raw.split(separator: "~", maxSplits: 1).last.map(String.init) ?? raw
    return humanizeSlug(base)
  }

  static func humanizeSlug(_ raw: String) -> String {
    let parts = raw.split { $0 == "-" || $0 == "_" }.filter { !$0.isEmpty }
    guard !parts.isEmpty else { return raw }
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

  /// Returns the MCP server prefix for `mcp__server__tool_name`, if present.
  static func mcpServerName(_ raw: String) -> String? {
    guard raw.hasPrefix("mcp__") else { return nil }
    let parts = raw.dropFirst(5).components(separatedBy: "__")
    guard parts.count >= 2, !parts[0].isEmpty else { return nil }
    return parts[0]
  }

  /// Strips the `mcp__server__` prefix so card titles stay concise on one line.
  static func toolShortName(_ raw: String) -> String {
    guard raw.hasPrefix("mcp__") else { return raw }
    let parts = raw.dropFirst(5).components(separatedBy: "__")
    guard parts.count >= 2 else { return raw }
    return parts.dropFirst().joined(separator: "_")
  }

  /// Formats `mcp__server__tool_name` as `server · tool_name` for inline summaries.
  static func toolDisplayName(_ raw: String) -> String {
    guard let server = mcpServerName(raw) else { return raw }
    return "\(server) · \(toolShortName(raw))"
  }

  /// Groups MCP tools by server name and built-in tools by tool name for Inspector filters.
  static func toolFilterGroup(_ raw: String) -> String {
    mcpServerName(raw) ?? raw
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

  static func localTimestamp(_ date: Date) -> String {
    let format = Date.FormatStyle.dateTime.month(.abbreviated).day().hour().minute()
    let sameYear = Calendar.current.isDate(date, equalTo: .now, toGranularity: .year)
    return date.formatted(sameYear ? format : format.year())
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

struct DispatchAgentModel: Codable, Equatable {
  var provider: String?
  var id: String?
  var thinking: String?

  var badgeText: String? {
    let parts = [id, thinking].compactMap { $0 }.filter { !$0.isEmpty }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }
}

struct DispatchAgent: Codable, Identifiable, Equatable {
  let id: String
  var description: String
  var capabilities: DispatchCapabilities?
  var model: DispatchAgentModel?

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
  var dictation: String?
  var dictationAudio: Bool?
}

struct DispatchSourceStatus: Codable, Identifiable, Equatable {
  let id: String
  let label: String
  var path: String?
  var issues: [String]
}

struct DispatchChatOrigin: Codable, Equatable {
  var assignedBy: String?
  var schedule: String?
  var scheduledAt: Double?
}

struct DispatchQuestion: Codable, Identifiable, Equatable {
  let id: String
  let text: String
  var recommendation: String?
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
  var inbox: String?
  var questions: [DispatchQuestion]?
  var activity: String?
  var addressable: Bool?
  var capabilities: DispatchCapabilities?
  var origin: DispatchChatOrigin?
  var ownerUserId: String?
  var visibility: String?
  var participants: [String]?

  /// Replaces raw scheduled-run slugs (`inbox-screening · 2026-12-05T22:00:00.000Z`)
  /// with a clean human title while keeping the raw title searchable and in Run Info.
  var displayTitle: String {
    if title == "New chat" { return "New conversation" }
    if let schedule = origin?.schedule, !schedule.isEmpty {
      return DispatchNames.humanizeSlug(schedule)
    }
    let parts = title.components(separatedBy: " · ")
    if parts.count == 2, DispatchDates.parse(parts[1]) != nil {
      return DispatchNames.humanizeSlug(parts[0])
    }
    return title
  }

  private static let humanTransports: Set<String> = [
    "cli", "web", "slack", "google-chat", "phone", "email",
  ]

  var isChat: Bool { parentId == nil && Self.humanTransports.contains(transport ?? "") }
  var kindLabel: String { isChat ? "Chat" : "Run" }

  var agentDisplayName: String { DispatchNames.agentName(agent) }
  var isActive: Bool { activity == "working" || activity == "waiting" }
  var createdDate: Date? { DispatchDates.parse(createdAt) }

  var startLabel: String {
    guard let date = createdDate, date.timeIntervalSince1970 > 0 else { return "Start time unknown" }
    return DispatchDates.localTimestamp(date)
  }

  var searchableText: String {
    [
      title, displayTitle, nativeTitle ?? "", agent, agentDisplayName,
      origin?.schedule ?? "",
      source ?? "", sourceLabel ?? "", transport ?? "", session ?? "",
      id, conversationId.map(String.init) ?? "",
    ].joined(separator: " ").lowercased()
  }
}

struct DispatchAttachment: Codable, Equatable {
  var isRecording: Bool { mimeType == "audio/mp4" }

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
  var isCompaction: Bool {
    isRuntime && text.hasPrefix("The conversation history before this point was compacted")
  }
  var isUser: Bool { provenance == "user" || (provenance == nil && role == "user") }
  var isThinkingOnly: Bool {
    !isRuntime && !isUser && !(thinking ?? "").isEmpty
      && text.isEmpty && (commentary ?? "").isEmpty && (error ?? "").isEmpty
      && (attachments ?? []).isEmpty && (artifacts ?? []).isEmpty && details == nil
  }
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
  var liveReply: String? {
    guard role == "assistant", !isRuntime else { return nil }
    if !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return text }
    return error == nil ? nil : "An agent request failed. Check the conversation for details."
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
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
    return (try? encoder.encode(self)).flatMap { String(data: $0, encoding: .utf8) } ?? ""
  }

  /// Unwraps MCP `[{"type":"text","text":"..."}]` blocks and pretty-prints embedded JSON.
  var readableText: String {
    if let unwrapped = Self.unwrapMCPTextBlocks(from: self) {
      return Self.prettyPrintIfJSON(unwrapped)
    }
    if case .string(let s) = self {
      return Self.prettyPrintIfJSON(s)
    }
    return text
  }

  private static func unwrapMCPTextBlocks(from value: DispatchJSON) -> String? {
    let blocks: [DispatchJSON]
    switch value {
    case .array(let arr):
      blocks = arr
    case .object(let obj):
      if case .array(let content) = obj["content"] {
        blocks = content
      } else {
        return nil
      }
    default:
      return nil
    }
    guard !blocks.isEmpty else { return nil }
    var texts: [String] = []
    for block in blocks {
      guard case .object(let dict) = block,
        case .string(let kind) = dict["type"], kind == "text",
        case .string(let body) = dict["text"]
      else { return nil }
      texts.append(body)
    }
    return texts.joined(separator: "\n\n")
  }

  private static func prettyPrintIfJSON(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard
      (trimmed.hasPrefix("{") && trimmed.hasSuffix("}"))
        || (trimmed.hasPrefix("[") && trimmed.hasSuffix("]")),
      let data = trimmed.data(using: .utf8),
      let obj = try? JSONSerialization.jsonObject(with: data),
      let pretty = try? JSONSerialization.data(
        withJSONObject: obj, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]),
      let rendered = String(data: pretty, encoding: .utf8)
    else { return raw }
    return rendered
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
  var mcpServer: String? { DispatchNames.mcpServerName(name) }
  var displayName: String { DispatchNames.toolDisplayName(name) }
  var shortName: String { DispatchNames.toolShortName(name) }
  var filterGroup: String { DispatchNames.toolFilterGroup(name) }

  private var primaryArgumentSnippet: String? {
    let detail =
      input?.stringField("command")
      ?? input?.stringField("path")
      ?? input?.stringField("query")
      ?? input?.stringField("url")
      ?? input?.stringField("action")
      ?? input?.stringField("skill")
      ?? input?.stringField("agent")
    guard let detail, !detail.isEmpty else { return nil }
    return detail.split(separator: "\n", maxSplits: 1).first.map(String.init) ?? detail
  }

  var summaryTitle: String {
    if name == "request_status" { return "Request status" }
    if let snippet = primaryArgumentSnippet {
      return "\(displayName) · \(snippet)"
    }
    return displayName
  }

  /// Concise card title that avoids wrapping `server ·` onto its own line in narrow panes.
  var cardTitle: String {
    if name == "request_status" { return "Request status" }
    if let snippet = primaryArgumentSnippet {
      return "\(shortName) · \(snippet)"
    }
    return shortName
  }

  var subtitleLine: String {
    if let mcpServer { return "\(mcpServer) · \(statusLabel)" }
    return statusLabel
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
  var toolCalls: [DispatchTool]?
  var partialThinking: String?
  var tools: [String]?
  var error: String?
  var readOnly: String?
  var readOnlyReason: String?
  var observation: String?
  var demo: Bool?
  var background: Bool?
  var retry: DispatchRetry?

  var isBusy: Bool {
    running || retry != nil || background == true || queued > 0 || !(tools ?? []).isEmpty
  }

  // The inbox can mix human steering with internal agent follow-ups.
  // Match our receipts before labeling anything as steering.
  func steeringSubmissions(for outgoing: [OutgoingMessage]) -> Set<Int> {
    guard running, queued > 0, !outgoing.isEmpty, let turns else { return [] }
    let receipts = Set(outgoing.compactMap(\.submissionId))
    return receipts.intersection(turns.lazy.filter { $0.status == "queued" }.map(\.submissionId))
  }

  // Steering a human request into an agent's return turn mixes senders and
  // can prevent the host from verifying the owner for private operations.
  var processingAgentReply: Bool {
    guard running, let turns else { return false }
    let placed = Set(turns.filter { $0.status == "placed" }.compactMap(\.entryId))
    return !placed.isEmpty && messages.reversed().contains { message in
      message.role == "user" && message.provenance == "agent"
        && Int(message.entryIdPrefix).map(placed.contains) == true
    }
  }

  /// Worker returns have their own submission. Follow the saved request back to the caller.
  func liveDelegation(for reply: DispatchMessage, in delegations: [Int: String]) -> String? {
    guard reply.background != true,
      let index = messages.firstIndex(where: { $0.id == reply.id }),
      let input = messages[..<index].last(where: { $0.role == "user" && !$0.isRuntime }),
      let entry = Int(input.entryIdPrefix),
      let submission = turns?.first(where: { $0.entryId == entry })?.submissionId else { return nil }
    if let direct = delegations[submission] { return direct }
    for tool in (toolCalls ?? []).reversed() where tool.name == "request_status" && tool.status == "completed" {
      guard let inputs = tool.details?.stringField("inputs"),
        inputs.split(separator: ",").contains(where: { Int($0) == submission }),
        let request = tool.details?.stringField("id") else { continue }
      // A returning worker and a spoken follow-up can share one saved request.
      // Never attribute a combined result to an arbitrary voice turn.
      let matches = Set(request.split(separator: ",").compactMap { Int($0).flatMap { delegations[$0] } })
      return matches.count == 1 ? matches.first : nil
    }
    return nil
  }

  /// An assistant entry records one model attempt. The submission owns the outcome of the turn.
  var transcriptMessages: [DispatchMessage] {
    guard let turns, messages.contains(where: { $0.error != nil }) else { return messages }
    var statusByEntry: [String: String] = [:]
    for turn in turns {
      if let entry = turn.entryId { statusByEntry[String(entry)] = turn.status }
    }
    var transcript = messages
    var status: String?
    var lastFailure: Int?
    for (index, message) in messages.enumerated() {
      let boundary = statusByEntry[message.entryIdPrefix]
      if boundary != nil || message.role == "user" {
        status = boundary
        lastFailure = nil
      }
      guard message.role == "assistant", let error = message.error, !error.isEmpty else { continue }
      switch status {
      case "placed", "done":
        transcript[index].error = nil
      case "unanswered":
        if let lastFailure { transcript[lastFailure].error = nil }
        lastFailure = index
      default:
        break
      }
    }
    return transcript
  }

  var displayError: String? {
    error == retry?.error ? nil : error
  }

  var liveActivityText: String {
    if let observation, !observation.isEmpty { return observation }
    if let retry {
      let when = Date(timeIntervalSince1970: retry.at / 1000).formatted(
        date: .omitted, time: .standard)
      return "Retrying automatically at \(when)"
    }
    if let tools, !tools.isEmpty {
      return "Using \(tools.map(DispatchNames.toolDisplayName).joined(separator: ", "))"
    }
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

  func appendingDictation(_ words: String) -> DispatchDraft {
    let words = words.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !words.isEmpty else { return self }
    var result = self
    if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      result.text = words
    } else {
      result.text += (text.hasSuffix(" ") || text.hasSuffix("\n") ? "" : " ") + words
    }
    return result
  }
}

/// Display only. Delivery and retry always use the journaled request.
struct OutgoingMessage: Identifiable {
  let id: String
  let draft: DispatchDraft
  let afterSubmission: Int
  let previousCount: Int
  var submissionId: Int?

  func appears(in snapshot: DispatchSnapshot, userId: String?) -> Bool {
    func matches(_ message: DispatchMessage) -> Bool {
      message.isUser && message.userId == userId && message.text == draft.text
        && (message.attachments ?? []) == draft.attachments
    }
    // Some hosts omit turn metadata. Only compare newly appended messages.
    guard let turns = snapshot.turns else {
      return snapshot.messages.dropFirst(previousCount).contains(where: matches)
    }
    for turn in turns.reversed() {
      guard let entry = turn.entryId else { continue }
      if let submissionId {
        guard turn.submissionId == submissionId else { continue }
        return snapshot.messages.contains { $0.isUser && $0.entryIdPrefix == String(entry) }
      }
      // The stream can beat the HTTP receipt. Hide a matching preview only for a
      // new input from this sender, never treat its text as proof of delivery.
      guard turn.submissionId > afterSubmission else { break }
      if snapshot.messages.contains(where: { $0.entryIdPrefix == String(entry) && matches($0) }) {
        return true
      }
    }
    return false
  }
}

struct DispatchPending: Codable, Equatable {
  let requestId: String
  let draft: DispatchDraft
  var uncertain = false
}

struct DispatchComparison: Codable, Equatable, Identifiable {
  let id: String
  let firstAgent: String
  let secondAgent: String
  var firstChat: String?
  var secondChat: String?

  var title: String {
    "\(DispatchNames.agentName(firstAgent)) & \(DispatchNames.agentName(secondAgent))"
  }
}

struct DispatchCreation: Codable, Equatable {
  let agent: String
  let key: String
}

enum SidebarTab: String, CaseIterable, Identifiable {
  case chats
  case runs
  case projects
  case schedules
  case archive
  var id: String { rawValue }
  var title: String { rawValue.capitalized }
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
    case .thinking: return "Notes"
    case .info: return "Run"
    }
  }
}

enum ConversationItem: Identifiable {
  case message(message: DispatchMessage, continued: Bool)
  case exchange(AgentMessage, entry: String?)
  case thinkingGroup(id: String, entries: [String])
  case activity(turnId: String, calls: [DispatchTool])

  var id: String {
    switch self {
    case .message(let message, _): return "m-\(message.id)"
    case .exchange(let message, _): return message.anchor
    case .thinkingGroup(let id, _): return "t-\(id)"
    case .activity(let turnId, _): return "a-\(turnId)"
    }
  }

  /// Mirrors Dispatch Web's transcript ordering while collapsing consecutive
  /// thinking-only steps into one quiet disclosure row.
  static func build(from snapshot: DispatchSnapshot) -> [ConversationItem] {
    var items: [ConversationItem] = []
    var byMessage: [String: [DispatchTool]] = [:]
    var unanchored: [DispatchTool] = []
    let calls = (snapshot.toolCalls ?? []).filter { $0.name != "request_status" }
    for call in calls {
      if let after = call.afterMessageId, !after.isEmpty {
        byMessage[after, default: []].append(call)
      } else {
        unanchored.append(call)
      }
    }

    // Assemble each turn once. Long-running chats can contain hundreds of
    // calls, and appending to an array inside an enum copies it on every call.
    func turn(_ call: DispatchTool) -> String { call.turnId ?? call.afterMessageId ?? call.id }
    var groups = Dictionary(grouping: calls, by: turn)
    func addCalls(_ calls: [DispatchTool]) {
      for call in calls {
        let key = turn(call)
        if let group = groups.removeValue(forKey: key) {
          items.append(.activity(turnId: key, calls: group))
        }
      }
    }

    var previousAuthor: String?
    var shown = Set<String>()
    for message in snapshot.transcriptMessages {
      if message.isVisible {
        if let received = AgentMessage.received(message, in: snapshot.chat.id) {
          items.append(.exchange(received, entry: message.entryIdPrefix))
          previousAuthor = nil
        } else if message.isThinkingOnly, let thought = message.thinking {
          if case .thinkingGroup(let groupId, var entries) = items.last {
            entries.append(thought)
            items[items.count - 1] = .thinkingGroup(id: groupId, entries: entries)
          } else {
            items.append(.thinkingGroup(id: message.id, entries: [thought]))
          }
        } else {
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
      }
      if let calls = byMessage.removeValue(forKey: message.id) {
        addCalls(calls)
        // Keep the original tool in Activity, but place its message at the actual send step.
        for call in calls where call.name == "message_agent" {
          if let sent = AgentMessage.sent(call, in: snapshot.chat.id, at: message.at),
            shown.insert(sent.id).inserted
          {
            items.append(.exchange(sent, entry: nil))
            previousAuthor = nil
          }
        }
      }
    }
    for (_, calls) in byMessage.sorted(by: { $0.key < $1.key }) { addCalls(calls) }
    if !unanchored.isEmpty { addCalls(unanchored) }
    return items
  }
}
