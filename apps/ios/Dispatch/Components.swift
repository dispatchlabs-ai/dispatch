import SwiftUI

enum DispatchStyle {
  static let title = Font.subheadline.weight(.semibold)
  static let metadata = Font.caption
  static let secondary = Color.secondary
  static let surface = Color(.secondarySystemBackground)
  static let radius: CGFloat = 12
  static let gap: CGFloat = 8
  static let inset: CGFloat = 12
  static let actionSize: CGFloat = 44
  static let iconInset: CGFloat = 11
}

extension View {
  func dispatchSurface() -> some View {
    background(DispatchStyle.surface, in: RoundedRectangle(cornerRadius: DispatchStyle.radius))
  }

  func actionIcon(_ font: Font = .body) -> some View {
    self.font(font)
      .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
      .actionTarget()
  }

  func actionTarget() -> some View {
    self
      .frame(width: DispatchStyle.actionSize, height: DispatchStyle.actionSize)
      .contentShape(Rectangle())
  }
}

private struct MessageActionIcon: View {
  let symbol: String
  @ScaledMetric(relativeTo: .body) private var size: CGFloat = 18

  init(_ symbol: String) { self.symbol = symbol }

  var body: some View {
    let side = min(size, 24)
    Image(systemName: symbol)
      .resizable().scaledToFit()
      .frame(width: side, height: side)
      .actionTarget()
  }
}

struct ConversationTitle: View {
  let title: String
  let agent: String
  let activity: String?
  var outcome: String?
  var forked = false

  var body: some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(title).font(DispatchStyle.title).lineLimit(1)
      HStack(spacing: 5) {
        ActivityDot(activity: activity)
        Text(agent).lineLimit(1)
        if let outcome {
          Label(outcome, systemImage: "scope").lineLimit(1)
        } else if forked {
          Label("Fork", systemImage: "arrow.triangle.branch")
        }
      }
      .font(DispatchStyle.metadata)
      .foregroundStyle(DispatchStyle.secondary)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}

struct CopyTextButton: View {
  let text: String
  var label = "Copy"
  var iconOnly = false
  @State private var copied = false

  var body: some View {
    let symbol = copied ? "checkmark" : "doc.on.doc"
    Button {
      UIPasteboard.general.string = text
      copied = UIPasteboard.general.string == text
    } label: {
      if iconOnly {
        MessageActionIcon(symbol)
      } else {
        Label(copied ? "Copied" : label, systemImage: symbol)
      }
    }
    .font(DispatchStyle.metadata)
    .frame(minWidth: DispatchStyle.actionSize, minHeight: DispatchStyle.actionSize)
    .accessibilityLabel(copied ? "Copied" : label)
    .onChange(of: text) { _, _ in copied = false }
    .task(id: copied) {
      guard copied else { return }
      try? await Task.sleep(for: .seconds(1.5))
      if !Task.isCancelled { copied = false }
    }
  }
}

enum SendStatus: String, View {
  case opening = "Opening chat…"
  case sending = "Sending…"
  case steering = "Steering…"
  case sent = "Sent"

  var body: some View {
    Text(rawValue).font(DispatchStyle.metadata).foregroundStyle(DispatchStyle.secondary)
  }
}

struct MessageFooter: View {
  let text: String
  let at: Double?
  var sentAt: Double?
  var forkHere: (() -> Void)? = nil

  var body: some View {
    HStack(alignment: .center, spacing: 0) {
      ShareLink(item: text) {
        MessageActionIcon("square.and.arrow.up")
      }
      .accessibilityLabel("Share message")
      CopyTextButton(text: text, label: "Copy message", iconOnly: true)
      if let forkHere {
        Button(action: forkHere) { MessageActionIcon("arrow.triangle.branch") }
          .accessibilityLabel("Fork from here")
      }
      Spacer(minLength: DispatchStyle.gap)
      if let at {
        let timestamp = DispatchDates.messageTimestamp(at)
        Group {
          if let sentAt, at - sentAt >= 60_000 {
            let sent = DispatchDates.messageTimestamp(sentAt)
            ViewThatFits(in: .horizontal) {
              Text("Sent \(sent) · Added \(timestamp)").fixedSize()
              VStack(alignment: .trailing, spacing: 2) {
                Text("Sent \(sent)")
                Text("Added \(timestamp)")
              }
            }
          } else {
            Text(timestamp)
          }
        }
        .font(DispatchStyle.metadata)
        .monospacedDigit()
        .multilineTextAlignment(.trailing)
        .fixedSize(horizontal: false, vertical: true)
      }
    }
    .buttonStyle(.plain)
    .foregroundStyle(DispatchStyle.secondary)
    .padding(.leading, -DispatchStyle.iconInset)
  }
}

struct OutcomeSuggestion: View {
  let title: String
  var body: some View {
    VStack(alignment: .leading, spacing: DispatchStyle.gap) {
      Label("Suggested outcome", systemImage: "scope")
        .font(DispatchStyle.title).foregroundStyle(DispatchStyle.secondary)
      Text(title).textSelection(.enabled)
    }
  }
}
