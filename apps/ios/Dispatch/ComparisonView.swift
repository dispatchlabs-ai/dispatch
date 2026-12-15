import QuickLook
import SwiftUI

struct DispatchComparisonView: View {
  @ObservedObject var client: DispatchClient
  let pair: DispatchComparison
  let wide: Bool
  let onOpenMessage: (String, String, String) -> Void
  let close: () -> Void
  @State private var preview: URL?
  @FocusState private var composing: Bool

  var body: some View {
    VStack(spacing: 0) {
      HStack {
        Button("Chats", systemImage: "chevron.backward", action: close)
        Spacer()
        Text("Compare agents").font(.headline)
        Spacer()
        // Balance the title against the back button without a fixed text width.
        Label("Chats", systemImage: "chevron.backward").hidden().accessibilityHidden(true)
      }
      .padding(.horizontal).padding(.vertical, 8)
      Divider()
      if let first = pair.firstChat, let second = pair.secondChat {
        let layout =
          wide ? AnyLayout(HStackLayout(spacing: 0)) : AnyLayout(VStackLayout(spacing: 0))
        layout {
          column(agent: pair.firstAgent, chat: first)
          Divider()
          column(agent: pair.secondAgent, chat: second)
        }
        Divider()
        HStack(alignment: .bottom, spacing: 12) {
          if composing {
            Button {
              composing = false
            } label: {
              Text("Done").frame(minWidth: 44, minHeight: 44)
            }
            .accessibilityHint("Hides the keyboard and keeps your draft")
          }
          TextField(
            "Message both agents",
            text: Binding(
              get: { client.draft(pair.id).text },
              set: { client.updateDraft(pair.id, DispatchDraft(text: $0)) }
            ), axis: .vertical
          )
          .focused($composing)
          .lineLimit(1...5).textFieldStyle(.roundedBorder)
          Button {
            Task { await client.sendBoth(pair) }
          } label: {
            Image(systemName: "arrow.up.circle.fill").font(.title)
          }
          .accessibilityLabel("Send to both agents")
          .disabled(
            !client.connected || client.draft(pair.id).isEmpty
              || [first, second].contains {
                client.pending($0) != nil || client.sending.contains($0)
              })
        }
        .padding(.horizontal).padding(.vertical, 8)
        if !client.connected || !client.error.isEmpty {
          Text(client.error.isEmpty ? "Connecting to Dispatch…" : client.error)
            .font(.caption).foregroundStyle(.secondary).padding(.horizontal)
        }
      }
    }
    .quickLookPreview($preview)
  }

  private func column(agent: String, chat: String) -> some View {
    let snapshot = client.snapshot(chat)
    return VStack(alignment: .leading, spacing: 0) {
      HStack {
        Text(DispatchNames.agentName(agent)).font(.headline)
        if let installation = DispatchNames.installationName(agent) {
          Text(installation).font(.caption).foregroundStyle(.secondary)
        }
        Spacer()
        if snapshot?.isBusy == true || client.sending.contains(chat) {
          ProgressView().controlSize(.small)
        }
      }
      .padding(.horizontal, 14).padding(.vertical, 8)
      .background(Color(.secondarySystemBackground))
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 12) {
          ForEach(snapshot?.transcriptMessages ?? []) { message in
            if message.isVisible && !message.isRuntime && !message.isThinkingOnly {
              if message.isUser {
                Text(message.text).font(.subheadline)
                  .padding(9).background(.tint.opacity(0.1), in: RoundedRectangle(cornerRadius: 10))
              } else if let received = AgentMessage.received(message, in: chat) {
                LinkedAgentMessage(client: client, message: received, chatID: chat) {
                  onOpenMessage(chat, $0, $1)
                }
              } else if !message.text.isEmpty {
                VStack(alignment: .leading, spacing: DispatchStyle.gap) {
                  MarkdownText(text: message.text)
                  MessageFooter(text: message.text, at: message.at)
                }
              }
              if let error = message.error, !error.isEmpty { Text(error).foregroundStyle(.red) }
            }
          }
          if let snapshot {
            if !snapshot.partial.isEmpty { MarkdownText(text: snapshot.partial) }
            if !snapshot.liveActivityText.isEmpty {
              Text(snapshot.liveActivityText).font(.caption).foregroundStyle(.secondary)
            }
            if !snapshot.isBusy && !snapshot.idleOutcomeText.isEmpty {
              Text(snapshot.idleOutcomeText).font(.caption).foregroundStyle(.secondary)
            }
            if let error = snapshot.displayError, !error.isEmpty { Text(error).foregroundStyle(.red) }
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 14).padding(.vertical, 10).textSelection(.enabled)
      }
      .environment(\.markdownArtifacts, snapshot.map {
        MarkdownArtifacts($0, client: client, preview: $preview)
      })
      .defaultScrollAnchor(.bottom, for: .sizeChanges)
      if client.pending(chat) != nil && !client.sending.contains(chat) {
        if let problem = client.sendErrors[chat] {
          Text(problem).foregroundStyle(.red).font(.caption).padding(.horizontal)
        }
        Button("Retry message", systemImage: "arrow.clockwise") {
          Task { await client.send(chat, paired: true) }
        }
        .padding(8).disabled(!client.connected)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
  }
}
