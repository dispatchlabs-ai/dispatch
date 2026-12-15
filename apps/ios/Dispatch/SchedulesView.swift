import SwiftUI

struct DispatchSchedule: Decodable {
  struct LastRun: Decodable {
    let at: Date
    let status: String
    let chatId: String?

    var outcome: String {
      status == "completed" && chatId != nil ? "Answered" : status.capitalized
    }
  }

  let agent: String
  let id: String
  let cron: String
  let timezone: String
  let status: String
  let nextAt: Date?
  let last: LastRun?

  // Schedule IDs are unique within an agent, not across the installation.
  var key: String { agent + "/" + id }

  var owner: String {
    let name = DispatchNames.agentName(agent)
    guard let site = DispatchNames.installationName(agent) else { return name }
    return "\(name) (\(site))"
  }

  var cadence: String {
    let fields = cron.split(whereSeparator: \.isWhitespace)
    let fallback = "Cron: \(cron)"
    guard fields.count == 5, fields.suffix(3).allSatisfy({ $0 == "*" }) else { return fallback }
    if fields[1] == "*" {
      if fields[0] == "*" { return "Every minute" }
      if fields[0].hasPrefix("*/"), let step = Int(fields[0].dropFirst(2)),
        step > 1, 60 % step == 0 { return "Every \(step) minutes" }
      if fields[0] == "0" { return "Every hour" }
      return fallback
    }
    guard let minute = Int(fields[0]), (0..<60).contains(minute) else { return fallback }
    let parts = fields[1].split(separator: ",", omittingEmptySubsequences: false)
    let hours = parts.compactMap { Int($0) }
    guard hours.count == parts.count, hours.allSatisfy({ (0..<24).contains($0) }) else { return fallback }
    // Format the rule's wall clock, not an occurrence converted to the phone's zone.
    let clock = Date.FormatStyle(timeZone: .gmt).hour().minute()
    let times = hours.sorted().map { hour in
      Date(timeIntervalSince1970: Double(hour * 3600 + minute * 60)).formatted(clock)
    }
    return "Daily at " + times.formatted(.list(type: .and))
  }
}

struct SchedulesView: View {
  @ObservedObject var client: DispatchClient
  let chats: [String: DispatchChat]
  let open: (String) -> Void
  let signIn: () -> Void
  @Environment(\.scenePhase) private var scenePhase

  private enum StateOfList {
    case loading, loaded([DispatchSchedule]), unavailable(String)
  }
  @State private var state = StateOfList.loading
  @State private var request = UUID()

  private var canRefresh: Bool { scenePhase == .active && client.connected && !client.needsSignIn }

  var body: some View {
    List {
      if !client.connected || client.needsSignIn {
        DispatchConnectionStatus(client: client, signIn: signIn)
      } else {
        switch state {
        case .loading:
          ProgressView("Loading schedules…").frame(maxWidth: .infinity).listRowSeparator(.hidden)
        case .unavailable(let message):
          ContentUnavailableView(message, systemImage: "calendar.badge.exclamationmark",
            description: Text("Pull down to refresh."))
            .listRowSeparator(.hidden)
        case .loaded(let schedules):
          if schedules.isEmpty {
            ContentUnavailableView("No schedules", systemImage: "calendar").listRowSeparator(.hidden)
          } else {
            group("Upcoming · local time", schedules.filter { $0.nextAt != nil })
            group("No next run · local time", schedules.filter { $0.nextAt == nil })
          }
        }
      }
    }
    .listStyle(.plain)
    .refreshable { await refresh() }
    .task(id: canRefresh) {
      guard canRefresh else { return }
      while !Task.isCancelled {
        await refresh()
        do { try await Task.sleep(for: .seconds(30)) } catch { return }
      }
    }
  }

  private func refresh() async {
    guard canRefresh else { return }
    let token = UUID()
    request = token
    do {
      let rows = try await client.schedules()
      guard request == token, !Task.isCancelled else { return }
      state = .loaded(rows.sorted {
        if $0.nextAt == $1.nextAt { return $0.key < $1.key }
        return ($0.nextAt ?? .distantFuture) < ($1.nextAt ?? .distantFuture)
      })
    } catch {
      guard request == token, !Task.isCancelled, !(error is CancellationError) else { return }
      switch (error as? DispatchFailure)?.status {
      case 404, 409, 501: state = .unavailable("Schedules unavailable on this host")
      case 403: state = .unavailable("No access to schedules")
      default: state = .unavailable("Couldn’t load schedules")
      }
    }
  }

  @ViewBuilder
  private func group(_ title: String, _ schedules: [DispatchSchedule]) -> some View {
    if !schedules.isEmpty {
      Section(title) {
        ForEach(schedules, id: \.key) { schedule in
          VStack(alignment: .leading, spacing: 4) {
            Text(DispatchNames.humanizeSlug(schedule.id)).font(.headline)
            HStack(spacing: 5) {
              Text(schedule.owner)
              Text("·")
              Text(schedule.status.capitalized)
                .foregroundStyle(schedule.status == "error" ? Color.red : .secondary)
            }
            .font(.subheadline).foregroundStyle(.secondary)
            if let next = schedule.nextAt {
              Text("Next: \(DispatchDates.localTimestamp(next))").font(.subheadline.weight(.medium))
            }
            Text("\(schedule.cadence) · \(schedule.timezone)")
              .font(.caption).foregroundStyle(.secondary)
            if let last = schedule.last {
              let summary = "Last: \(last.outcome) · \(DispatchDates.localTimestamp(last.at))"
              if let id = last.chatId, chats[id] != nil {
                Button { open(id) } label: {
                  HStack {
                    Text(summary).multilineTextAlignment(.leading)
                    Spacer(minLength: 0)
                    Image(systemName: "chevron.right")
                  }
                  .frame(minHeight: 44).contentShape(Rectangle())
                }
                .buttonStyle(.plain).foregroundStyle(.tint)
                .accessibilityLabel("Open last run. \(summary)")
              } else {
                Text(summary).foregroundStyle(.secondary)
              }
            } else {
              Text("No previous run").foregroundStyle(.secondary)
            }
          }
          .font(.caption)
          .fixedSize(horizontal: false, vertical: true)
        }
      }
    }
  }
}
