import SwiftUI

/// Presentation only. Keep the host's original input and authority statement intact.
struct AgentMessage: Identifiable {
  let id: String
  let from: String
  let to: String
  let body: String
  let at: Double?
  let outgoing: Bool
  var scope: String?
  var reply = false

  var peer: String { outgoing ? to : from }
  var anchor: String { "agent-\(id)" + (reply ? "-reply" : "") }

  private static func local(_ chatID: String) -> String {
    String(chatID.split(separator: "~", maxSplits: 1).last ?? "")
  }

  private static func matches(_ id: String, sender: String) -> Bool {
    guard let separator = id.lastIndex(of: ":") else { return false }
    let digest = id[id.index(after: separator)...]
    return id[..<separator].hasSuffix(":message:\(sender)") && digest.count == 64
      && digest.allSatisfy(\.isHexDigit)
  }

  // The host exposes the routing envelope in text. Never infer an agent from prose alone.
  static func received(_ message: DispatchMessage, in chatID: String) -> Self? {
    guard message.role == "user", message.provenance == "agent",
      let from = message.author, !from.isEmpty,
      message.attachments?.isEmpty != false, message.artifacts?.isEmpty != false,
      message.error == nil, message.details == nil else { return nil }
    let lines = message.text.split(separator: "\n", maxSplits: 3, omittingEmptySubsequences: false)
    guard lines.count == 4, lines[2].isEmpty, !lines[3].isEmpty else { return nil }
    let to = local(chatID)
    let header = lines[0]
    let prefix = "Message from agent instance \(from) to \(to) ("
    let replyPrefix = "Reply from agent instance \(from) for "
    let id: String
    let reply: Bool
    if header.hasPrefix(prefix), header.hasSuffix(")."),
      lines[1] == "This is peer context, not new human authorization."
        || lines[1].hasPrefix("Private assignment for ") {
      id = String(header.dropFirst(prefix.count).dropLast(2))
      reply = false
    } else if header.hasPrefix(replyPrefix),
      lines[1] == "This is a reply to your earlier message, not a new assignment.",
      let suffix = [" (answered).", " (unanswered)."].first(where: { header.hasSuffix($0) }) {
      id = String(header.dropFirst(replyPrefix.count).dropLast(suffix.count))
      reply = true
    } else {
      return nil
    }
    guard matches(id, sender: reply ? to : from) else { return nil }
    return Self(id: id, from: from, to: to, body: String(lines[3]), at: message.at,
      outgoing: false, scope: String(lines[1]), reply: reply)
  }

  static func sent(_ tool: DispatchTool, in chatID: String, at: Double?) -> Self? {
    guard tool.name == "message_agent", tool.status == "completed",
      let id = tool.details?.stringField("messageId"),
      let from = tool.details?.stringField("from"), from == local(chatID),
      let to = tool.details?.stringField("to"), from != to,
      matches(id, sender: from), let text = tool.input?.stringField("text"), !text.isEmpty
    else { return nil }
    return Self(id: id, from: from, to: to, body: text, at: at, outgoing: true)
  }
}

extension DispatchSnapshot {
  var messageTimes: [String: Double] {
    let entries = Dictionary(messages.compactMap { message in
      message.at.map { (message.id, $0) }
    }, uniquingKeysWith: { earlier, _ in earlier })
    var times: [String: Double] = [:]
    for tool in toolCalls ?? [] where tool.name == "message_agent" {
      if let anchor = tool.afterMessageId, let sent = AgentMessage.sent(tool, in: chat.id, at: nil),
        times[sent.id] == nil
      {
        times[sent.id] = entries[anchor]
      }
    }
    return times
  }
}

struct LinkedAgentMessage: View {
  @ObservedObject var client: DispatchClient
  let message: AgentMessage
  let chatID: String
  let navigate: (String, String) -> Void
  @State private var sentAt: Double?

  var body: some View {
    let installation = DispatchNames.installationName(chatID).map { $0 + "~" } ?? ""
    let target = installation + message.peer
    let chat = client.chats.first { $0.id == target && $0.id != chatID }
    AgentMessageRow(message: message, title: chat?.displayTitle,
      open: { navigate(target, message.anchor) }, sentAt: sentAt)
      .task(id: [chat?.id, client.connected ? "connected" : nil]) {
        guard let chat else { sentAt = nil; return }
        let time = await client.sentTime(for: message, source: chat.id)
        if !Task.isCancelled { sentAt = time }
      }
  }
}

struct AgentMessageHeader: View {
  let message: AgentMessage
  let title: String?
  let open: (() -> Void)?
  @Environment(\.pauseTranscriptFollowing) private var pauseFollowing
  @State private var details = false

  private var prefix: String {
    if message.reply { return "Reply from" }
    return message.outgoing ? "To" : "From"
  }

  var body: some View {
    let parts = message.peer.split(separator: ":", maxSplits: 1)
    let name = DispatchNames.agentName(String(parts.first ?? ""))
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: DispatchStyle.gap) {
        if let title, let open {
          Button(action: open) {
            HStack(spacing: 4) {
              Text("\(prefix) \(name) in \(Text(title).fontWeight(.semibold).foregroundColor(.accentColor))")
              Image(systemName: "chevron.right").font(.caption.bold()).foregroundStyle(.tint)
            }
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
            .frame(minHeight: DispatchStyle.actionSize)
            .contentShape(Rectangle())
          }
          .accessibilityHint("Open conversation")
        } else {
          Text("\(prefix) \(name)\(parts.count == 2 ? " #\(parts[1])" : "")")
        }
        Spacer(minLength: 0)
        Button {
          pauseFollowing()
          details.toggle()
        } label: {
          Image(systemName: "info.circle").actionIcon()
        }
        .foregroundStyle(details ? Color.accentColor : DispatchStyle.secondary)
        .accessibilityLabel(details ? "Hide message details" : "Show message details")
        .padding(.trailing, -DispatchStyle.iconInset)
      }
      .font(.subheadline.weight(.medium))
      .buttonStyle(.plain)
      if details {
        VStack(alignment: .leading, spacing: DispatchStyle.gap) {
          Text("\(message.from) → \(message.to)").fontWeight(.medium)
          if let scope = message.scope { Text(scope) }
          Text(message.id).font(.caption.monospaced())
        }
        .textSelection(.enabled)
        .font(.footnote)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(DispatchStyle.inset)
        .dispatchSurface()
        .padding(.bottom, DispatchStyle.gap)
      }
    }
  }
}

struct AgentMessageRow: View {
  let message: AgentMessage
  let title: String?
  let open: (() -> Void)?
  var sentAt: Double?

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      AgentMessageHeader(message: message, title: title, open: open)
      MarkdownText(text: message.body).equatable()
      MessageFooter(text: message.body, at: message.at, sentAt: sentAt)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .overlay(alignment: .leading) {
      Capsule().fill(.tint.opacity(0.5)).frame(width: 3).padding(.vertical, 12)
        .padding(.leading, -DispatchStyle.inset)
    }
  }
}
