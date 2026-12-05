import SwiftUI

struct ToolActivityView: View {
  let tools: [DispatchTool]
  var onInspect: ((DispatchTool) -> Void)? = nil
  @Environment(\.pauseTranscriptFollowing) private var pauseFollowing
  @State private var expanded = false

  private var active: [DispatchTool] { tools.filter(\.isActive) }
  private var failures: Int { tools.filter { $0.status == "failed" }.count }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(alignment: .center, spacing: 8) {
        Button {
          pauseFollowing()
          withAnimation(.easeInOut(duration: 0.18)) { expanded.toggle() }
        } label: {
          HStack(spacing: 10) {
            Group {
              if !active.isEmpty {
                ProgressView().controlSize(.mini)
              } else {
                Image(systemName: failures > 0 ? "exclamationmark.triangle" : "terminal")
                  .foregroundStyle(failures > 0 ? .red : .secondary)
              }
            }
            .frame(width: 18)

            VStack(alignment: .leading, spacing: 2) {
              Text(
                "\(tools.count) \(tools.count == 1 ? "tool call" : "tool calls")"
                  + (active.isEmpty ? "" : " · \(active.count) active")
                  + (failures > 0 ? " · \(failures) failed" : "")
              )
              .font(.subheadline.weight(.medium))
              .foregroundStyle(.primary)

              if let current = active.first {
                Text(current.summaryTitle)
                  .font(.caption)
                  .foregroundStyle(.secondary)
                  .lineLimit(1)
              } else if let first = tools.first {
                Text(
                  tools.count == 1
                    ? first.summaryTitle
                    : "\(first.displayName) and \(tools.count - 1) more"
                )
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
              }
            }
            Spacer(minLength: 4)
            Image(systemName: expanded ? "chevron.down" : "chevron.right")
              .font(.caption.weight(.semibold))
              .foregroundStyle(.secondary)
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)

        if let onInspect, let target = active.first ?? tools.first {
          Button {
            onInspect(target)
          } label: {
            Image(systemName: "sidebar.right")
              .font(.caption)
              .padding(6)
              .background(Color(.tertiarySystemFill), in: Circle())
          }
          .buttonStyle(.plain)
          .foregroundStyle(.secondary)
          .accessibilityLabel("Open in Inspector")
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 10)

      if expanded {
        Divider().padding(.horizontal, 12)
        LazyVStack(alignment: .leading, spacing: 10) {
          ForEach(tools.prefix(40)) { ToolDetailView(tool: $0) }
          if tools.count > 40, let onInspect, let first = tools.first {
            Button("Inspect all \(tools.count) tool calls in Inspector") {
              onInspect(first)
            }
            .font(.caption.weight(.semibold))
            .padding(.top, 4)
          }
        }
        .padding(12)
      }
    }
    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))
    .accessibilityIdentifier("tool-activity")
  }
}

struct ToolDetailView: View {
  let tool: DispatchTool
  var initiallyExpanded = false
  @Environment(\.pauseTranscriptFollowing) private var pauseFollowing
  @State private var expanded = false

  private var output: String { tool.output?.readableText ?? tool.progress?.readableText ?? "" }

  private var statusIcon: (name: String, color: Color) {
    switch tool.status {
    case "completed": return ("checkmark.circle.fill", .green)
    case "failed": return ("exclamationmark.circle.fill", .red)
    case "cancelled": return ("stop.circle", .orange)
    case "running": return ("bolt.circle.fill", .blue)
    case "pending", "waiting": return ("clock", .orange)
    default: return ("circle.dotted", .secondary)
    }
  }

  private static func compactId(_ raw: String) -> String {
    let head = raw.split(separator: "|", maxSplits: 1).first.map(String.init) ?? raw
    return head.count > 16 ? "\(head.prefix(14))…" : head
  }

  private var metadataLine: String? {
    var parts: [String] = []
    if tool.shortName != tool.name { parts.append(tool.name) }
    if let callId = tool.callId { parts.append("call \(Self.compactId(callId))") }
    if let entryId = tool.entryId { parts.append("entry \(entryId)") }
    if let turnId = tool.turnId { parts.append("turn \(turnId)") }
    if let parent = tool.parentCallId { parts.append("child of \(Self.compactId(parent))") }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  var body: some View {
    DisclosureGroup(
      isExpanded: Binding(
        get: { expanded },
        set: {
          pauseFollowing()
          expanded = $0
        })
    ) {
      VStack(alignment: .leading, spacing: 8) {
        if let meta = metadataLine {
          Text(meta)
            .font(.caption2)
            .foregroundStyle(.tertiary)
            .textSelection(.enabled)
        }
        if let arguments = tool.input?.readableText, !arguments.isEmpty {
          Text("Input").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
          ToolOutput(text: arguments)
        }
        if let result = tool.output?.readableText, !result.isEmpty {
          Text("Result").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
          ToolOutput(text: result)
        }
        if let details = tool.details?.readableText, !details.isEmpty {
          Text("Details").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
          ToolOutput(text: details)
        }
        if let progress = tool.progress?.readableText, !progress.isEmpty {
          Text("Live output").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
          ToolOutput(text: progress)
        }
        if tool.output == nil && tool.progress == nil {
          Text(
            tool.isActive
              ? "Awaiting a native result."
              : "Result payload unavailable."
          )
          .font(.caption)
          .foregroundStyle(.secondary)
        }
        if !output.isEmpty {
          CopyTextButton(text: output, label: "Copy output")
        }
      }
      .padding(.top, 8)
    } label: {
      HStack(alignment: .center, spacing: 8) {
        if tool.status == "running" {
          ProgressView().controlSize(.mini).frame(width: 16)
        } else {
          Image(systemName: statusIcon.name)
            .font(.subheadline)
            .foregroundStyle(statusIcon.color)
            .frame(width: 16)
        }
        VStack(alignment: .leading, spacing: 2) {
          Text(tool.cardTitle)
            .font(.subheadline.weight(.medium))
            .foregroundStyle(.primary)
            .multilineTextAlignment(.leading)
            .lineLimit(2)
          Text(tool.subtitleLine)
            .font(.caption2)
            .foregroundStyle(.secondary)
        }
        Spacer(minLength: 4)
      }
      .frame(minHeight: 36)
    }
    .tint(.secondary)
    .onAppear {
      if initiallyExpanded { expanded = true }
    }
  }
}

struct ThinkingGroupView: View {
  let entries: [String]
  @Environment(\.pauseTranscriptFollowing) private var pauseFollowing
  @State private var expanded = false

  private var label: String {
    if entries.count == 1 {
      let clean = entries[0].replacingOccurrences(of: "**", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
      let firstLine = clean.split(separator: "\n", maxSplits: 1).first.map(String.init) ?? ""
      return firstLine.count <= 48 && !firstLine.isEmpty ? "Thinking · \(firstLine)" : "Thinking"
    }
    return "Thinking · \(entries.count) steps"
  }

  var body: some View {
    DisclosureGroup(
      isExpanded: Binding(
        get: { expanded },
        set: {
          pauseFollowing()
          expanded = $0
        })
    ) {
      VStack(alignment: .leading, spacing: 8) {
        ForEach(Array(entries.enumerated()), id: \.offset) { idx, thought in
          if entries.count > 1 && idx > 0 { Divider() }
          MarkdownText(text: thought)
        }
      }
      .padding(.top, 8)
    } label: {
      Label(label, systemImage: "brain")
        .font(.caption.weight(.medium))
        .foregroundStyle(.secondary)
        .lineLimit(1)
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 8)
    .background(Color(.secondarySystemBackground).opacity(0.6), in: RoundedRectangle(cornerRadius: 10))
    .tint(.secondary)
  }
}

struct TaskInputView: View {
  let text: String
  var isCompaction = false
  var initiallyExpanded = false
  @Environment(\.pauseTranscriptFollowing) private var pauseFollowing
  @State private var expanded = false

  var body: some View {
    DisclosureGroup(
      isExpanded: Binding(
        get: { expanded },
        set: {
          pauseFollowing()
          expanded = $0
        })
    ) {
      VStack(alignment: .leading, spacing: 8) {
        Text(text)
          .font(.system(.caption, design: .monospaced))
          .textSelection(.enabled)
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(10)
          .background(Color(.tertiarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
        CopyTextButton(text: text, label: isCompaction ? "Copy summary" : "Copy task input")
      }
      .padding(.top, 8)
    } label: {
      HStack(spacing: 8) {
        Image(systemName: isCompaction ? "rectangle.compress.vertical" : "doc.text")
          .foregroundStyle(.secondary)
        Text(isCompaction ? "Context compacted" : "Task input")
          .font(.subheadline.weight(.medium))
        Spacer()
        Text("\(text.count.formatted()) chars")
          .font(.caption)
          .foregroundStyle(.secondary)
      }
    }
    .padding(12)
    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))
    .tint(.secondary)
    .onAppear {
      if initiallyExpanded { expanded = true }
    }
  }
}

struct ReplyDetailsView: View {
  let details: DispatchReplyDetails
  var initiallyExpanded = false
  @Environment(\.pauseTranscriptFollowing) private var pauseFollowing
  @State private var expanded = false

  var body: some View {
    DisclosureGroup(
      isExpanded: Binding(
        get: { expanded },
        set: {
          pauseFollowing()
          expanded = $0
        })
    ) {
      MarkdownText(text: details.text)
        .padding(.top, 8)
    } label: {
      Label(details.label, systemImage: "list.bullet.rectangle")
        .font(.subheadline.weight(.medium))
        .foregroundStyle(.secondary)
    }
    .padding(12)
    .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))
    .tint(.secondary)
    .onAppear {
      if initiallyExpanded { expanded = true }
    }
  }
}

private struct ToolOutput: View {
  let text: String
  @State private var showFull = false
  @ScaledMetric(relativeTo: .caption) private var lineHeight = 18

  private static let previewLimit = 6000

  private var isTruncated: Bool { !showFull && text.count > Self.previewLimit }
  private var displayed: String {
    isTruncated ? String(text.prefix(Self.previewLimit)) + "\n…" : text
  }
  private var formattedSize: String {
    ByteCountFormatter.string(fromByteCount: Int64(text.utf8.count), countStyle: .file)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      ScrollView([.vertical, .horizontal]) {
        Text(displayed)
          .font(.system(.caption, design: .monospaced))
          .textSelection(.enabled)
          .fixedSize()
          .padding(10)
      }
      .frame(
        height: min(
          240,
          max(56, CGFloat(displayed.components(separatedBy: "\n").count) * lineHeight + 20))
      )
      .background(Color(.tertiarySystemBackground), in: RoundedRectangle(cornerRadius: 8))

      if isTruncated {
        Button("Show full output (\(formattedSize))") {
          showFull = true
        }
        .font(.caption2.weight(.medium))
        .buttonStyle(.plain)
        .foregroundStyle(Color.accentColor)
      }
    }
  }
}
