import SwiftUI

struct DispatchAvatarView: View {
  @ObservedObject var client: DispatchClient
  let identity: String
  var isUser = false
  var size: CGFloat = 28

  private var key: String { isUser ? "user" : "agent:\(identity)" }
  private var label: String { isUser ? "You" : DispatchNames.agentName(identity) }

  private var initials: String {
    let words = label.split(separator: " ")
    if words.count >= 2 {
      return String(words[0].prefix(1) + words[1].prefix(1)).uppercased()
    }
    return String(label.prefix(2)).uppercased()
  }

  private var tint: Color {
    if isUser { return .secondary }
    let palette: [Color] = [
      .indigo, .orange, .teal, .purple, .blue, .pink, .green, .brown,
    ]
    var hash: UInt64 = 14695981039346656037
    for byte in identity.utf8 {
      hash ^= UInt64(byte)
      hash &*= 1099511628211
    }
    return palette[Int(hash % UInt64(palette.count))]
  }

  var body: some View {
    Group {
      if let image = client.avatarImages[key] {
        Image(uiImage: image)
          .resizable()
          .scaledToFill()
      } else {
        ZStack {
          Circle().fill(tint.opacity(0.18))
          if isUser {
            Image(systemName: "person.fill")
              .font(.system(size: size * 0.45, weight: .semibold))
              .foregroundStyle(tint)
          } else {
            Text(initials)
              .font(.system(size: size * 0.38, weight: .semibold, design: .rounded))
              .foregroundStyle(tint)
          }
        }
      }
    }
    .frame(width: size, height: size)
    .clipShape(Circle())
    .overlay(Circle().strokeBorder(.primary.opacity(0.08), lineWidth: 0.5))
    .onAppear { client.requestAvatarIfNeeded(key: key) }
    .onChange(of: key) { _, next in client.requestAvatarIfNeeded(key: next) }
    .accessibilityHidden(true)
  }
}

struct ActivityDot: View {
  let activity: String?

  var body: some View {
    if let color = dotColor {
      Circle()
        .fill(color)
        .frame(width: 7, height: 7)
        .accessibilityHidden(true)
    }
  }

  private var dotColor: Color? {
    switch activity {
    case "working": return .green
    case "waiting": return .orange
    case "unanswered": return .red
    case "unavailable": return .secondary
    default: return nil
    }
  }
}
