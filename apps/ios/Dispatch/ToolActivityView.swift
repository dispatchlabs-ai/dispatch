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
                Text(tools.count == 1 ? first.summaryTitle : "\(first.name) and \(tools.count - 1) more")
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
        VStack(alignment: .leading, spacing: 10) {
          ForEach(tools) { ToolDetailView(tool: $0) }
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

  private var output: String { tool.output?.text ?? tool.progress?.text ?? "" }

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

  private var metadataLine: String? {
    var parts: [String] = []
    if let callId = tool.callId { parts.append("Call \(callId)") }
    if let entryId = tool.entryId { parts.append("entry \(entryId)") }
    if let turnId = tool.turnId { parts.append("turn \(turnId)") }
    if let parent = tool.parentCallId { parts.append("child of \(parent)") }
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
        if let arguments = tool.input?.text, !arguments.isEmpty {
          Text("Input").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
          ToolOutput(text: arguments)
        }
        if let result = tool.output?.text, !result.isEmpty {
          Text("Result").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
          ToolOutput(text: result)
        }
        if let details = tool.details?.text, !details.isEmpty {
          Text("Details").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
          ToolOutput(text: details)
        }
        if let progress = tool.progress?.text, !progress.isEmpty {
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
          Text(tool.summaryTitle)
            .font(.subheadline.weight(.medium))
            .foregroundStyle(.primary)
            .multilineTextAlignment(.leading)
            .lineLimit(2)
          Text(tool.statusLabel)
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

struct TaskInputView: View {
  let text: String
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
        CopyTextButton(text: text, label: "Copy task input")
      }
      .padding(.top, 8)
    } label: {
      HStack(spacing: 8) {
        Image(systemName: "doc.text")
          .foregroundStyle(.secondary)
        Text("Task input")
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
  @ScaledMetric(relativeTo: .caption) private var lineHeight = 18
  var body: some View {
    ScrollView([.vertical, .horizontal]) {
      Text(text).font(.system(.caption, design: .monospaced)).textSelection(.enabled).fixedSize()
        .padding(10)
    }
    .frame(
      height: min(240, max(56, CGFloat(text.components(separatedBy: "\n").count) * lineHeight + 20))
    )
    .background(Color(.tertiarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
  }
}
