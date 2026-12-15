#if DEBUG
import SwiftUI

/// Uses the shipping views. All examples are local, including linked conversations.
struct ComponentGallery: View {
  @State private var showingSource = false
  private let now = Date.now.timeIntervalSince1970 * 1000

  private var incoming: AgentMessage {
    AgentMessage(id: "sample", from: "assistant:2", to: "assistant:4",
      body: "I checked the revised itinerary. The earlier train gives us time to walk to the museum.",
      at: now, outgoing: false, scope: "This is peer context, not new human authorization.")
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        GroupBox("Conversation") {
          VStack(alignment: .leading, spacing: DispatchStyle.gap) {
            HStack(spacing: 0) {
              if showingSource {
                Button { showingSource = false } label: {
                  Image(systemName: "chevron.left").actionIcon()
                }.accessibilityLabel("Back")
              }
              ConversationTitle(title: showingSource ? "Train times" : "Weekend itinerary",
                agent: "Assistant", activity: nil, outcome: showingSource ? nil : "Weekend trip", forked: showingSource)
              Image(systemName: "waveform").actionIcon()
              Image(systemName: "ellipsis").actionIcon()
            }
            Divider()
            let text = showingSource ? "The timetable is up to date." : "I’ve saved the new itinerary."
            Text(text)
            if !showingSource {
              OutcomeSuggestion(title: "Catch the early train and arrive before the museum opens.")
            }
            MessageFooter(text: text, at: showingSource ? now - 840_000 : now, forkHere: { showingSource.toggle() })
            if showingSource {
              AgentMessageRow(message: AgentMessage(id: "sample", from: incoming.from, to: incoming.to,
                body: incoming.body, at: now - 720_000, outgoing: true),
                title: "Weekend itinerary", open: { showingSource = false })
            } else {
              AgentMessageRow(message: incoming, title: "Train times",
                open: { showingSource = true }, sentAt: now - 720_000)
            }
          }
          .padding(.top, DispatchStyle.gap)
        }

        GroupBox("Outgoing messages") {
          VStack(alignment: .trailing, spacing: DispatchStyle.gap) {
            SendStatus.opening
            SendStatus.sending
            SendStatus.sent
            SendStatus.steering
          }
          .frame(maxWidth: .infinity, alignment: .trailing)
        }

        GroupBox("Projects") {
          let brief = ProjectBrief(goal: "Arrive before the museum opens.",
            success: "Book the train.\nAllow time to walk.", status: "The timetable is out.",
            next: "Check the first departure.")
          let idea = TrackedOutcome(title: "Find a morning train", tracking: false)
          VStack(spacing: 0) {
            ProjectRow(project: ConversationProject(id: "Weekend trip", items: [idea], brief: brief), selected: true)
            BriefView(brief: brief).padding(DispatchStyle.inset)
            ProjectChatContext(name: "Weekend trip", context: brief.goal)
            ProjectChatContext(name: "Library visit", context: nil)
            ProjectRow(project: ConversationProject(id: "Library visit", items: []), selected: false)
          }
        }

        GroupBox("Message actions") {
          VStack(alignment: .leading) {
            MessageFooter(text: "Sample reply", at: now)
            Divider()
            MessageFooter(text: "Older message", at: now - 172_800_000, sentAt: now - 173_520_000)
            Divider()
            MessageFooter(text: "No timestamp", at: nil)
            Divider()
            CopyTextButton(text: "let count = 1", label: "Copy code")
          }
        }

        GroupBox("Agent messages") {
          VStack(alignment: .leading) {
            AgentMessageHeader(message: incoming, title: nil, open: nil)
            Divider()
            AgentMessageHeader(message: incoming,
              title: "Alternate routes via the waterfront and the historic district",
              open: { showingSource = true })
          }
        }
      }
      .padding()
    }
    .navigationTitle("Components")
    .navigationBarTitleDisplayMode(.inline)
  }
}

#Preview("Components") {
  NavigationStack { ComponentGallery() }
}

#Preview("Narrow · Dark · Large text") {
  NavigationStack { ComponentGallery() }
    .frame(width: 320)
    .preferredColorScheme(.dark)
    .dynamicTypeSize(.accessibility1)
}
#endif
