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

  struct Definition: Decodable {
    let input: String?
    let conversation: String?
    let command: [String]?
    let missed: String
    let endAt: String?

    // Preserve argument boundaries, including empty strings and embedded whitespace.
    var commandLine: String? {
      command?.map { argument in
        if !argument.isEmpty && argument.allSatisfy({ $0.isLetter || $0.isNumber || "-_./:=+".contains($0) }) {
          return argument
        }
        return "'" + argument.replacingOccurrences(of: "'", with: "'\\''") + "'"
      }.joined(separator: " ")
    }
  }

  let kind: String?
  let definition: Definition?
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
  enum Presentation {
    case list((DispatchSchedule) -> Void)
    case detail(DispatchSchedule)
  }

  @ObservedObject var client: DispatchClient
  let presentation: Presentation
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
          if case .detail(let selected) = presentation {
            if let current = schedules.first(where: { $0.key == selected.key }) {
              details(current)
            } else {
              ContentUnavailableView("Schedule unavailable", systemImage: "calendar.badge.exclamationmark")
            }
          } else if schedules.isEmpty {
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
      let selection: DispatchSchedule? = if case .detail(let item) = presentation { item } else { nil }
      let rows = try await client.schedules(detail: selection)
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
    if case .list(let inspect) = presentation, !schedules.isEmpty {
      Section(title) {
        ForEach(schedules, id: \.key) { schedule in
          VStack(alignment: .leading, spacing: 4) {
            Button { inspect(schedule) } label: {
              HStack {
                VStack(alignment: .leading, spacing: 4) {
                  heading(schedule)
                  if let next = schedule.nextAt {
                    Text("Next: \(DispatchDates.localTimestamp(next))").font(.subheadline.weight(.medium))
                  }
                  Text("\(schedule.cadence) · \(schedule.timezone)").foregroundStyle(.secondary)
                  if linkedChat(schedule) == nil { lastRun(schedule) }
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").foregroundStyle(.tertiary)
              }
              .multilineTextAlignment(.leading)
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Show schedule details")
            if linkedChat(schedule) != nil { lastRun(schedule) }
          }
          .font(.caption)
          .fixedSize(horizontal: false, vertical: true)
        }
      }
    }
  }

  private func heading(_ schedule: DispatchSchedule) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(DispatchNames.humanizeSlug(schedule.id)).font(.headline)
      Text([schedule.kind?.capitalized, schedule.owner, schedule.status.capitalized]
        .compactMap { $0 }.joined(separator: " · "))
        .font(.subheadline).foregroundStyle(schedule.status == "error" ? Color.red : .secondary)
    }
  }

  private func linkedChat(_ schedule: DispatchSchedule) -> String? {
    guard let id = schedule.last?.chatId, chats[id] != nil else { return nil }
    return id
  }

  @ViewBuilder
  private func lastRun(_ schedule: DispatchSchedule) -> some View {
    if let last = schedule.last {
      let summary = "Last: \(last.outcome) · \(DispatchDates.localTimestamp(last.at))"
      if let id = linkedChat(schedule) {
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

  @ViewBuilder
  private func details(_ schedule: DispatchSchedule) -> some View {
    heading(schedule)
    if let definition = schedule.definition {
      if let prompt = definition.input {
        Section("Scheduled prompt") {
          Text(verbatim: prompt).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
          LabeledContent("Conversation", value: definition.conversation == "new" ? "New each run" : "Existing chat")
        }
      } else if schedule.kind == "command" {
        Section("Command · No agent chat") {
          if let command = definition.commandLine {
            Text(verbatim: command).font(.system(.body, design: .monospaced))
              .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
          } else {
            Text("Command arguments are private.").foregroundStyle(.secondary)
          }
        }
      }
    } else {
      Text("This host doesn’t provide schedule definitions.").foregroundStyle(.secondary)
    }
    Section("Timing") {
      LabeledContent("Repeats", value: schedule.cadence)
      LabeledContent("Time zone", value: schedule.timezone)
      if let next = schedule.nextAt {
        LabeledContent("Next in local time", value: DispatchDates.localTimestamp(next))
      }
      if let definition = schedule.definition {
        LabeledContent("If missed", value: definition.missed == "latest" ? "Catch up once" : "Skip")
        if let end = definition.endAt { LabeledContent("Ends", value: end) }
      }
    }
    Section("Latest run · local time") { lastRun(schedule) }
  }
}
