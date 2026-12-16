import Foundation
import SwiftUI
import UIKit

private struct InboxPreferences: Codable {
  struct Placement: Codable {
    let createdAt: String
    let archived: Bool
    let voiceIDs: Set<String>
  }

  var focused = false
  var placements: [String: Placement]?

  func placement(for root: DispatchChat) -> Placement? {
    guard let saved = placements?[root.id], saved.createdAt == root.createdAt else { return nil }
    return saved
  }

  static func file(for account: WebAccount) -> URL {
    URL.applicationSupportDirectory.appending(path: "Dispatch/\(account.storageKey).inbox.json")
  }

  static func load(for account: WebAccount) -> Self {
    guard let data = try? Data(contentsOf: file(for: account)),
      let preferences = try? JSONDecoder().decode(Self.self, from: data)
    else { return Self() }
    return preferences
  }
}

struct ProjectDraft: Codable {
  var name: String
  let owner: String
  var agent: String
  var context: String?
}

private struct ChatCache: Codable {
  var agents: [DispatchAgent] = []
  var chats: [DispatchChat] = []
  var recentChats: [ConversationRef: Date] = [:]
  var sources: [DispatchSourceStatus] = []
  var avatars: [String] = []
  var snapshots: [String: DispatchSnapshot] = [:]
  var drafts: [String: DispatchDraft] = [:]
  var pending: [String: DispatchPending] = [:]
  var voicePending: [String: [DispatchPending]] = [:]
  var comparisons: [DispatchComparison] = []
  var creation: DispatchCreation?
  var newChat: DispatchCreation?
  var projectDrafts: [String: ProjectDraft] = [:]
  var forks: [String: ConversationFork] = [:]
  /// Maps conversation ID to the review signature last acknowledged by the user.
  var reviewed: [String: String] = [:]

  static let archiveDelay: TimeInterval = 30 * 60

  // The sidebar has no last-message timestamp. Remember when work finishes even
  // if the phone isn't subscribed to that conversation's transcript.
  mutating func replaceChats(_ rows: [DispatchChat]) {
    let now = Date.now
    let active = Set(chats.lazy.filter { $0.isChat && $0.isActive }.map(ConversationRef.init))
    recentChats = recentChats.filter { now.timeIntervalSince($0.value) < Self.archiveDelay }
    for row in rows where row.isChat && !row.isActive && active.contains(ConversationRef(row)) {
      recentChats[ConversationRef(row)] = now
    }
    chats = rows
  }

  func recent(_ chat: DispatchChat, since cutoff: Date) -> Bool {
    if let last = recentChats[ConversationRef(chat)], last > cutoff { return true }
    if let snapshot = snapshots[chat.id], snapshot.chat.createdAt == chat.createdAt,
      let at = snapshot.messages.last(where: { $0.at != nil })?.at,
      at > cutoff.timeIntervalSince1970 * 1000 { return true }
    return (chat.createdDate ?? .distantPast) > cutoff
  }

  private static func url(for account: WebAccount) -> URL {
    URL.applicationSupportDirectory.appending(path: "Dispatch/\(account.storageKey).json")
  }

  static func load(for account: WebAccount) throws -> Self {
    let file = url(for: account)
    guard FileManager.default.fileExists(atPath: file.path) else { return Self() }
    let decoder = JSONDecoder()
    let data = try Data(contentsOf: file)
    return try decoder.decode(Self.self, from: data)
  }

  init() {}

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    agents = try c.decodeIfPresent([DispatchAgent].self, forKey: .agents) ?? []
    chats = try c.decodeIfPresent([DispatchChat].self, forKey: .chats) ?? []
    recentChats = try c.decodeIfPresent([ConversationRef: Date].self, forKey: .recentChats) ?? [:]
    sources = try c.decodeIfPresent([DispatchSourceStatus].self, forKey: .sources) ?? []
    avatars = try c.decodeIfPresent([String].self, forKey: .avatars) ?? []
    snapshots = try c.decodeIfPresent([String: DispatchSnapshot].self, forKey: .snapshots) ?? [:]
    drafts = try c.decodeIfPresent([String: DispatchDraft].self, forKey: .drafts) ?? [:]
    pending = try c.decodeIfPresent([String: DispatchPending].self, forKey: .pending) ?? [:]
    voicePending = try c.decodeIfPresent([String: [DispatchPending]].self, forKey: .voicePending) ?? [:]
    comparisons = try c.decodeIfPresent([DispatchComparison].self, forKey: .comparisons) ?? []
    creation = try c.decodeIfPresent(DispatchCreation.self, forKey: .creation)
    forks = try c.decodeIfPresent([String: ConversationFork].self, forKey: .forks) ?? [:]
    newChat = try c.decodeIfPresent(DispatchCreation.self, forKey: .newChat)
    projectDrafts = try c.decodeIfPresent([String: ProjectDraft].self, forKey: .projectDrafts) ?? [:]
    reviewed = try c.decodeIfPresent([String: String].self, forKey: .reviewed) ?? [:]
  }

  func save(for account: WebAccount) throws {
    let file = Self.url(for: account)
    try FileManager.default.createDirectory(
      at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
    try JSONEncoder().encode(self).write(
      to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
  }
}

@MainActor final class DispatchClient: ObservableObject {
  @Published private(set) var account: WebAccount?
  @Published private(set) var call: VoiceCall?
  @Published private(set) var currentUser: DispatchCurrentUser?
  @Published private(set) var connected = false
  @Published private(set) var connecting = false
  @Published private(set) var needsSignIn = false
  @Published private var cache = ChatCache()
  @Published private var inbox = InboxPreferences()
  @Published private(set) var work = ConversationWork()
  @Published private(set) var workError: String?
  @Published var error = ""
  @Published private(set) var sending: Set<String> = []
  @Published private(set) var outgoing: [String: [OutgoingMessage]] = [:]
  @Published private(set) var stopping: Set<String> = []
  @Published private(set) var stopNoticedChatId: String?
  @Published private(set) var creating = false
  @Published private(set) var avatarImages: [String: UIImage] = [:]

  private var connection: WebConnection? {
    didSet {
      for task in timeLookups.values { task.cancel() }
      timeLookups.removeAll()
      sentTimes.removeAll()
    }
  }
  private var timeLookups: [String: Task<[String: Double], Never>] = [:]
  private var sentTimes: [String: [String: Double]] = [:]
  private var navigationTask: Task<Void, Never>?
  private var conversationTasks: [String: Task<Void, Never>] = [:]
  private let cacheWrites = DispatchQueue(label: "Dispatch.cache", qos: .userInitiated)
  private var observationSave: Task<Void, Never>?
  private var loadingAvatars: Set<String> = []
  private var active = false
  private var changingAccount = false
  private var selected: [String] = []
  @Published private var openChats: Set<ConversationRef> = []
  @Published var dictating: String?
  private let savedAccountKey = "dispatch-web-account"

  var comparisons: [DispatchComparison] { cache.comparisons }
  @Published private(set) var sendErrors: [String: String] = [:]

  var connectionID: ObjectIdentifier? { connection.map(ObjectIdentifier.init) }
  var origin: String { account?.origin ?? "" }
  var agents: [DispatchAgent] { cache.agents }
  var chats: [DispatchChat] { cache.chats }
  var sources: [DispatchSourceStatus] { cache.sources }
  var availableAvatars: Set<String> { Set(cache.avatars) }
  var pendingCreation: DispatchCreation? { cache.creation }
  var newChat: DispatchCreation? { cache.newChat }
  var hasNewDraft: Bool {
    guard let newChat else { return false }
    return cache.forks[newChat.key] != nil || !draft(newChat.key).isEmpty || pendingCreation == newChat
  }
  var creatableAgents: [DispatchAgent] { agents.filter { $0.capabilities?.create != false } }
  var displayName: String { URL(string: origin)?.host ?? "Dispatch" }

  init() {
    guard let data = UserDefaults.standard.data(forKey: savedAccountKey) else { return }
    do {
      let saved = try JSONDecoder().decode(WebAccount.self, from: data)
      let account = try WebAccount(address: saved.origin, username: saved.username)
      self.account = account
      inbox = InboxPreferences.load(for: account)
      cache = try ChatCache.load(for: account)
      let restored = try WebConnection(account)
      connection = restored
      try restored.remember()
      loadWork(for: account)
    } catch { self.error = error.localizedDescription }
  }

  func connect(to address: String, username: String, password: String) async throws {
    guard !changingAccount, sending.isEmpty, !creating else {
      throw DispatchFailure(
        message: "Wait for the current request to finish before changing connections.")
    }
    let account = try WebAccount(address: address, username: username)
    flushObservations()
    changingAccount = true
    connecting = true
    stopObserving()
    defer {
      changingAccount = false
      connecting = false
      startObserving()
    }
    let candidate = try WebConnection(account)
    do {
      if !password.isEmpty { try await candidate.login(password: password) }
      let (agents, chats, sources) = try await candidate.catalog()
      let me = await candidate.whoami()
      var next = self.account == account ? cache : try ChatCache.load(for: account)
      next.agents = agents
      next.replaceChats(chats)
      next.sources = sources
      try cacheWrites.sync { try next.save(for: account) }
      try candidate.remember()
      let saved = try JSONEncoder().encode(account)
      connection?.close()
      if self.account != account {
        inbox = InboxPreferences.load(for: account)
        endVoice()
        openChats = []
        dictating = nil
        selected = []
        sendErrors = [:]
        outgoing = [:]
        avatarImages = [:]
        loadingAvatars = []
      }
      connection = candidate
      self.account = account
      currentUser = me
      cache = next
      UserDefaults.standard.set(saved, forKey: savedAccountKey)
      connected = true
      needsSignIn = false
      error = ""
      loadWork(for: account)
    } catch {
      candidate.close()
      throw error
    }
  }

  func signOut() async throws {
    guard !changingAccount, sending.isEmpty, !creating, let connection else {
      throw DispatchFailure(message: "Wait for the current request to finish before signing out.")
    }
    changingAccount = true
    stopObserving()
    defer {
      changingAccount = false
      startObserving()
    }
    flushObservations()
    try await connection.logout()
    UserDefaults.standard.removeObject(forKey: savedAccountKey)
    endVoice()
    self.connection = nil
    openChats = []
    dictating = nil
    selected = []
    sendErrors = [:]
    outgoing = [:]
    account = nil
    inbox = InboxPreferences()
    work = ConversationWork()
    workError = nil
    currentUser = nil
    cache = ChatCache()
    avatarImages = [:]
    loadingAvatars = []
    connected = false
    connecting = false
    needsSignIn = false
    error = ""
  }

  // MARK: - Classification & Tree Helpers

  var chatsById: [String: DispatchChat] {
    Dictionary(uniqueKeysWithValues: cache.chats.map { ($0.id, $0) })
  }

  var focusedInbox: Bool { inbox.focused }

  func setFocusedInbox(_ enabled: Bool) {
    var next = inbox
    next.focused = enabled
    saveInbox(next)
  }

  @discardableResult
  private func saveInbox(_ next: InboxPreferences) -> Bool {
    guard let account, !changingAccount else { return false }
    do {
      try JSONEncoder().encode(next).write(
        to: InboxPreferences.file(for: account),
        options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      inbox = next
      return true
    } catch {
      self.error = "Could not save inbox preferences: \(error.localizedDescription)"
      return false
    }
  }

  // Use the latest sidebar state at the time of the swipe, including nested work.
  func setArchived(_ archived: Bool, for chat: DispatchChat) -> Bool {
    let index = chatsById
    guard let root = index[chat.id], root.createdAt == chat.createdAt else { return false }
    let layout = sidebarLayout(index)
    guard let current = layout.tabs[root.id], (current == .archive) != archived,
      !layout.protected.contains(root.id) else { return false }

    // Filing a retry never sends or discards it. A different request must still surface.
    let requests = cache.voicePending.filter { id, _ in
      guard let row = index[id] else { return false }
      return rootChat(of: row, byId: index).id == root.id
    }
    var next = inbox
    var placements = next.placements ?? [:]
    placements[root.id] = .init(createdAt: root.createdAt, archived: archived,
      voiceIDs: archived ? Set(requests.values.flatMap { $0.map(\.requestId) }) : [])
    next.placements = placements
    return saveInbox(next)
  }

  func sidebarLayout(_ byId: [String: DispatchChat]) -> (tabs: [String: SidebarTab], protected: Set<String>) {
    let cutoff = Date.now.addingTimeInterval(-ChatCache.archiveDelay)
    var tabs: [String: SidebarTab] = [:]
    var protected: Set<String> = []
    for chat in byId.values {
      let root = rootChat(of: chat, byId: byId)
      let saved = inbox.placement(for: root)
      let keepOpen = chat.isActive || chat.inbox == "needs_input" || chat.questions?.isEmpty == false
        || !draft(chat.id).isEmpty || pending(chat.id) != nil || sending.contains(chat.id)
        || call?.id == chat.id || dictating == chat.id
      if keepOpen { protected.insert(root.id) }
      let retry = pendingVoice(chat.id).contains { saved?.voiceIDs.contains($0.requestId) != true }
      // A grace period changes automatic placement only. Idle chats can still be swiped away.
      let wouldArchive = saved?.archived ?? (inbox.focused || root.inbox == "archived")
      let grace = wouldArchive && saved == nil && chat.isChat
        && (openChats.contains(ConversationRef(chat)) || cache.recent(chat, since: cutoff))
      if keepOpen || retry || grace || !wouldArchive {
        tabs[root.id] = root.isChat ? .chats : .runs
      } else if tabs[root.id] == nil {
        tabs[root.id] = .archive
      }
    }
    return (tabs, protected)
  }

  func tab(for chat: DispatchChat) -> SidebarTab {
    var byId = chatsById
    if byId[chat.id] == nil { byId[chat.id] = chat }
    let root = rootChat(of: chat, byId: byId)
    return sidebarLayout(byId).tabs[root.id] ?? .archive
  }

  func rootChat(of chat: DispatchChat, byId: [String: DispatchChat]? = nil) -> DispatchChat {
    let index = byId ?? chatsById
    var seen: Set<String> = []
    var root = chat
    while let pid = root.parentId, let parent = index[pid], !seen.contains(root.id) {
      seen.insert(root.id)
      root = parent
    }
    return root
  }

  func ancestors(of id: String) -> [String] {
    let index = chatsById
    var result: [String] = []
    var current = index[id]?.parentId
    while let pid = current, let parent = index[pid], !result.contains(pid) {
      result.append(pid)
      current = parent.parentId
    }
    return result
  }

  func workers(of parentId: String) -> [DispatchChat] {
    cache.chats
      .filter { $0.parentId == parentId }
      .sorted { Self.newestFirst($0, $1) }
  }

  func parent(of chat: DispatchChat) -> DispatchChat? {
    guard let parentId = chat.parentId else { return nil }
    return cache.chats.first { $0.id == parentId }
  }

  static func newestFirst(_ a: DispatchChat, _ b: DispatchChat) -> Bool {
    if a.createdAt != b.createdAt { return a.createdAt > b.createdAt }
    return a.id < b.id
  }

  // MARK: - Review Triage

  /// Captures the latest observable state of a conversation/run so new agent activity
  /// automatically resurfaces a previously reviewed item as unreviewed.
  func reviewSignature(for chat: DispatchChat) -> String {
    if let snap = cache.snapshots[chat.id] {
      let lastId = snap.messages.last?.id ?? ""
      return "\(chat.activity ?? "")|\(snap.messages.count)|\(lastId)|\(snap.toolCalls?.count ?? 0)"
    }
    return "\(chat.activity ?? "")|\(chat.nativeTitle ?? chat.title)|\(chat.createdAt)"
  }

  func isReviewed(_ chat: DispatchChat) -> Bool {
    guard let saved = cache.reviewed[chat.id] else { return false }
    return saved == reviewSignature(for: chat)
  }

  func needsReview(_ chat: DispatchChat) -> Bool {
    guard !chat.isActive else { return false }
    return !isReviewed(chat)
  }

  func markReviewed(_ chatId: String) {
    guard let chat = cache.chats.first(where: { $0.id == chatId }) else { return }
    cache.reviewed[chatId] = reviewSignature(for: chat)
    saveObservation()
  }

  func markUnreviewed(_ chatId: String) {
    cache.reviewed.removeValue(forKey: chatId)
    saveObservation()
  }

  func toggleReviewed(_ chatId: String) {
    guard let chat = cache.chats.first(where: { $0.id == chatId }) else { return }
    if isReviewed(chat) {
      markUnreviewed(chatId)
    } else {
      markReviewed(chatId)
    }
  }

  func markAllReviewed(_ ids: [String]) {
    let index = chatsById
    for id in ids {
      if let chat = index[id], !chat.isActive {
        cache.reviewed[id] = reviewSignature(for: chat)
      }
    }
    saveObservation()
  }

  func nextUnreviewed(in tab: SidebarTab, after currentId: String? = nil, agentFilter: String? = nil)
    -> DispatchChat?
  {
    let tabs = sidebarLayout(chatsById).tabs
    let candidates = cache.chats
      .filter { chat in
        guard tabs[chat.id] == tab else { return false }
        if let agentFilter, chat.agent != agentFilter { return false }
        return needsReview(chat)
      }
      .sorted { Self.newestFirst($0, $1) }
    guard !candidates.isEmpty else { return nil }
    if let currentId, let idx = candidates.firstIndex(where: { $0.id == currentId }) {
      let nextIdx = candidates.index(after: idx)
      return nextIdx < candidates.endIndex ? candidates[nextIdx] : candidates.first
    }
    return candidates.first
  }

  // MARK: - Avatars

  func requestAvatarIfNeeded(key: String) {
    guard availableAvatars.contains(key),
      avatarImages[key] == nil,
      !loadingAvatars.contains(key),
      let connection
    else { return }
    loadingAvatars.insert(key)
    Task { [weak self] in
      defer { self?.loadingAvatars.remove(key) }
      guard let data = try? await connection.avatarData(key: key),
        let image = UIImage(data: data)
      else { return }
      guard self?.connection === connection else { return }
      self?.avatarImages[key] = image
    }
  }

  // MARK: - Persistence & Observation

  private func persist() throws {
    guard let account else { throw DispatchFailure(message: "Connect to Dispatch first.") }
    let snapshot = cache
    try cacheWrites.sync { try snapshot.save(for: account) }
  }

  // Serialize full-cache writes with the few synchronous account and draft transitions.
  // Senders await their exact journal entry before making the network request.
  private func saveCache() async throws {
    guard let account else { throw DispatchFailure(message: "Connect to Dispatch first.") }
    observationSave?.cancel()
    observationSave = nil
    let snapshot = cache
    try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
      cacheWrites.async {
        done.resume(with: Result { try snapshot.save(for: account) })
      }
    }
  }

  private func saveObservation() {
    guard observationSave == nil else { return }
    observationSave = Task { [weak self] in
      do { try await Task.sleep(for: .milliseconds(350)) } catch { return }
      guard let self else { return }
      self.observationSave = nil
      let owner = self.account
      do { try await self.saveCache() } catch {
        if owner == self.account {
          self.error = "Could not save the offline copy: \(error.localizedDescription)"
        }
      }
    }
  }

  private func flushObservations() {
    guard observationSave != nil else { return }
    observationSave?.cancel()
    observationSave = nil
    do { try persist() } catch { self.error = error.localizedDescription }
  }

  func setActive(_ value: Bool) {
    active = value
    if value {
      startObserving()
    } else {
      flushObservations()
      navigationTask?.cancel()
      navigationTask = nil
      watchSelected()
    }
  }

  private func stopObserving() {
    navigationTask?.cancel()
    navigationTask = nil
    for task in conversationTasks.values { task.cancel() }
    conversationTasks.removeAll()
  }

  func reconnect() {
    error = ""
    needsSignIn = false
    stopObserving()
    startObserving()
  }

  func refresh() async throws {
    guard let connection, !changingAccount else { return }
    let (agents, chats, sources) = try await connection.catalog()
    try Task.checkCancellation()
    guard self.connection === connection else { throw CancellationError() }
    if currentUser == nil { currentUser = await connection.whoami() }
    cache.agents = agents
    // The catalog omits live activity. Pull-to-refresh must not hide a running chat
    // while the sidebar stream waits for a change.
    let previous = chatsById
    let refreshed = chats.map { row in
      guard row.activity == nil, row.inbox == nil, let last = previous[row.id],
        last.createdAt == row.createdAt, last.isActive
      else { return row }
      var chat = row
      chat.activity = last.activity
      return chat
    }
    cache.replaceChats(refreshed)
    cache.sources = sources
    connected = true
    needsSignIn = false
    error = ""
    saveObservation()
  }

  private func reportConnectionError(_ error: Error) {
    connected = false
    needsSignIn = (error as? DispatchFailure)?.status == 401
    self.error = error.localizedDescription
    if needsSignIn { endVoice() }
    call?.refresh()
  }

  private func startObserving() {
    watchSelected()
    guard active, !changingAccount, !needsSignIn, let connection, navigationTask == nil else {
      return
    }
    navigationTask = Task {
      while !Task.isCancelled {
        do {
          connecting = !connected
          try await refresh()
          connecting = false
          try await connection.snapshots("/api/sidebar/events") { (update: SidebarUpdate) in
            guard !Task.isCancelled, self.connection === connection else { return }
            cache.agents = update.agents
            cache.replaceChats(update.chats)
            if let sources = update.sources { cache.sources = sources }
            if let avatars = update.avatars { cache.avatars = avatars }
            connected = true
            saveObservation()
          }
        } catch {
          guard !Task.isCancelled, self.connection === connection else { return }
          connecting = false
          // Older compatible Web installations provide a catalog without sidebar events.
          if (error as? DispatchFailure)?.status != 404 { reportConnectionError(error) }
          if needsSignIn { return }
        }
        do { try await Task.sleep(for: .seconds(2)) } catch { return }
      }
    }
  }

  private struct SidebarUpdate: Decodable {
    let agents: [DispatchAgent]
    let chats: [DispatchChat]
    let sources: [DispatchSourceStatus]?
    let avatars: [String]?
  }

  func selectedChatIs(_ id: String) -> Bool { active && selected == [id] }

  func select(_ id: String?, alongside other: String? = nil) {
    let ids = [id, other].compactMap { $0 }
    guard ids != selected else { return }
    let index = chatsById
    let tabs = sidebarLayout(index).tabs
    // Reading an archived conversation isn't a request to restore it.
    let visible = Set(ids.compactMap { index[$0] }.map { rootChat(of: $0, byId: index) }
      .filter { tabs[$0.id] == .chats }.map(ConversationRef.init))
    for ref in openChats.subtracting(visible) {
      cache.recentChats[ref] = .now
      saveObservation()
    }
    openChats = visible
    selected = ids
    stopNoticedChatId = nil
    watchSelected()
  }

  private func noteChatActivity(_ id: String) {
    guard !changingAccount, let chat = chats.first(where: { $0.id == id }), chat.isChat else { return }
    let ref = ConversationRef(chat)
    cache.recentChats[ref] = .now
    if selected.contains(id) { openChats.insert(ref) }
    saveObservation()
  }

  func startVoice(_ id: String) {
    guard call == nil, connected, !changingAccount, !needsSignIn else { return }
    let voice = VoiceCall(client: self, id: id)
    call = voice
    watchSelected()
    voice.start()
  }

  func endVoice() {
    guard let call else { return }
    noteChatActivity(call.id)
    self.call = nil
    call.stop()
    watchSelected()
  }

  // Diff the subscriptions so browsing never interrupts the call's event stream.
  func watchSelected() {
    guard !changingAccount, !needsSignIn, let connection else { return }
    var wanted = Set(active ? selected : [])
    if let call, !call.stopped { wanted.insert(call.id) }
    for id in conversationTasks.keys where !wanted.contains(id) {
      conversationTasks.removeValue(forKey: id)?.cancel()
    }
    for id in wanted where chatDraft(for: id) == nil && conversationTasks[id] == nil {
      conversationTasks[id] = observe(id, using: connection)
    }
  }

  private func receive(_ snapshot: DispatchSnapshot) {
    let id = snapshot.chat.id
    cache.snapshots[id] = snapshot
    if outgoing[id]?.isEmpty == false {
      outgoing[id]?.removeAll { $0.appears(in: snapshot, userId: currentUser?.userId) }
    }
  }

  private func observe(_ id: String, using connection: WebConnection) -> Task<Void, Never> {
    Task {
      if let initial = try? await connection.snapshot(chatId: id),
        !Task.isCancelled, self.connection === connection, initial.chat.id == id
      {
        receive(initial)
        connected = true
        if call?.id == id { call?.refresh() }
        saveObservation()
      }
      while !Task.isCancelled {
        do {
          try await connection.snapshots("/api/chats/\(Self.segment(id))/events") {
            (value: DispatchSnapshot) in
            guard !Task.isCancelled, self.connection === connection, value.chat.id == id else { return }
            receive(value)
            if !value.isBusy && stopNoticedChatId == id { stopNoticedChatId = nil }
            connected = true
            if call?.id == id { call?.refresh() }
            error = ""
            saveObservation()
          }
        } catch {
          guard !Task.isCancelled, self.connection === connection else { return }
          reportConnectionError(error)
          if needsSignIn { return }
        }
        do { try await Task.sleep(for: .seconds(2)) } catch { return }
      }
    }
  }

  private static func segment(_ value: String) -> String {
    value.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!
  }

  private func post(_ path: String, body: Data) async throws -> Data {
    guard !changingAccount, let connection else {
      throw DispatchFailure(message: "Connect to Dispatch first.")
    }
    do {
      let data = try await connection.data(path, method: "POST", body: body)
      guard self.connection === connection else { throw CancellationError() }
      return data
    } catch {
      if self.connection === connection, (error as? DispatchFailure)?.status == 401 {
        reportConnectionError(error)
      }
      throw error
    }
  }

  func dictationToken(context: [String]) async throws -> String {
    struct Session: Decodable { let token: String }
    let prompt = String(context.joined(separator: ", ").unicodeScalars.prefix(256))
    var hints = ["prompt": prompt]
    if let code = Locale.current.language.languageCode?.identifier, code.count == 2 {
      hints["language"] = code
    }
    let data = try await post("/api/dictation", body: JSONEncoder().encode(hints))
    return try JSONDecoder().decode(Session.self, from: data).token
  }

  private func liveVoice(for id: String) -> String {
    guard let account,
      let agent = chats.first(where: { $0.id == id })?.agent ?? snapshot(id)?.chat.agent
    else { return "vesper" }
    let file = URL.applicationSupportDirectory.appending(path: "Dispatch/\(account.storageKey).voices.json")
    guard let data = try? Data(contentsOf: file),
      let voices = try? JSONDecoder().decode([String: String].self, from: data),
      let name = voices[agent], name.wholeMatch(of: #/[a-z]{2,32}/#) != nil
    else { return "vesper" }
    return name
  }

  func connectVoice(_ id: String, offer: String) async throws -> String {
    struct Answer: Decodable { let sdp: String }
    let data = try await post("/api/chats/\(Self.segment(id))/voice",
      body: JSONEncoder().encode(["sdp": offer, "voice": liveVoice(for: id)]))
    return try JSONDecoder().decode(Answer.self, from: data).sdp
  }

  func pendingVoice(_ id: String) -> [DispatchPending] { cache.voicePending[id] ?? [] }

  func sendVoice(_ voice: VoiceCall, request: DispatchPending) async throws -> Int {
    let id = voice.id
    if !pendingVoice(id).contains(where: { $0.requestId == request.requestId }) {
      cache.voicePending[id, default: []].append(request)
    }
    try persist()
    // Wait only for an active peer response, never for independent work.
    // The original request is already saved for retry if the stream drops.
    let owner = account
    while snapshot(id)?.processingAgentReply == true {
      guard connected, call === voice, !voice.stopped, owner == account else { throw CancellationError() }
      try await Task.sleep(for: .milliseconds(100))
    }
    guard call === voice, !voice.stopped, owner == account else { throw CancellationError() }
    let payload = ["requestId": request.requestId, "text": request.draft.text]
    let data = try await post("/api/chats/\(Self.segment(id))/messages",
      body: JSONEncoder().encode(payload))
    struct Receipt: Decodable { let submissionId: Int }
    let receipt = try JSONDecoder().decode(Receipt.self, from: data)
    cache.voicePending[id]?.removeAll { $0.requestId == request.requestId }
    try persist()
    return receipt.submissionId
  }

  func schedules(detail: DispatchSchedule? = nil) async throws -> [DispatchSchedule] {
    guard let connection, !changingAccount, !needsSignIn else { throw CancellationError() }
    do {
      let query = detail.map { "?agent=\(Self.segment($0.agent))&id=\(Self.segment($0.id))" } ?? ""
      let data = try await connection.data("/api/schedules" + query)
      guard self.connection === connection, !changingAccount else { throw CancellationError() }
      let decoder = JSONDecoder()
      decoder.dateDecodingStrategy = .millisecondsSince1970
      return try decoder.decode([DispatchSchedule].self, from: data)
    } catch {
      guard self.connection === connection, !changingAccount else { throw CancellationError() }
      if (error as? DispatchFailure)?.status == 401 { reportConnectionError(error) }
      throw error
    }
  }

  // Read without selecting a conversation or changing its cached review signature.
  func readSnapshot(_ id: String) async throws -> DispatchSnapshot {
    guard connected, !changingAccount, let connection else {
      throw DispatchFailure(message: "Connect to Dispatch first.")
    }
    let snapshot = try await connection.snapshot(chatId: id)
    guard self.connection === connection, snapshot.chat.id == id else { throw CancellationError() }
    return snapshot
  }

  func snapshot(_ id: String) -> DispatchSnapshot? { cache.snapshots[id] }

  // The receiving timestamp can be much later than the sending tool call. Share reads
  // between visible rows and retain only timestamps, without marking the source reviewed.
  func sentTime(for message: AgentMessage, source: String) async -> Double? {
    guard !message.outgoing, !message.reply, chats.contains(where: { $0.id == source }) else { return nil }
    if let time = sentTimes[source]?[message.id] { return time }
    if let snapshot = snapshot(source) {
      let times = snapshot.messageTimes
      if let time = times[message.id] {
        sentTimes[source] = times
        return time
      }
    }
    guard let connection, connected else { return nil }
    if let lookup = timeLookups[source] { return await lookup.value[message.id] }
    let lookup = Task { (try? await readSnapshot(source).messageTimes) ?? [:] }
    timeLookups[source] = lookup
    let times = await lookup.value
    guard self.connection === connection else { return nil }
    timeLookups[source] = nil
    sentTimes[source] = times
    return times[message.id]
  }

  func draft(_ id: String) -> DispatchDraft { cache.drafts[id] ?? DispatchDraft() }
  func pending(_ id: String) -> DispatchPending? { cache.pending[id] }

  func updateDraft(_ id: String, _ value: DispatchDraft) {
    guard cache.pending[id] == nil, cache.creation?.key != id else { return }
    cache.drafts[id] = value
    saveObservation()
  }

  func appendDictatedText(_ dictated: String, recording: Data?, to id: String) {
    let trimmed = dictated.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, cache.pending[id] == nil else { return }
    var d = draft(id).appendingDictation(trimmed)
    if let recording {
      let number = d.attachments.filter(\.isRecording).count + 1
      let name = number == 1 ? "Dictation.m4a" : "Dictation \(number).m4a"
      d.attachments.append(DispatchAttachment(name: name, mimeType: "audio/mp4", data: recording.base64EncodedString()))
    }
    updateDraft(id, d)
  }

  // MARK: - Outcomes and conversation forks

  var outcomes: [TrackedOutcome] { work.items.filter(\.tracking) }

  func tracking(_ chat: DispatchChat) -> [TrackedOutcome] {
    outcomes.filter { $0.conversations.contains(ConversationRef(chat)) }
  }

  private func loadWork(for account: WebAccount) {
    do {
      work = try ConversationWork.load(for: account)
      workError = nil
    } catch {
      work = ConversationWork()
      workError = "Couldn’t read the outcomes on this iPhone. \(error.localizedDescription)"
    }
  }

  private func saveWork(_ next: ConversationWork) -> Bool {
    guard let account, !changingAccount else { return false }
    if let workError {
      error = workError
      return false
    }
    do {
      try next.save(for: account)
      work = next
      return true
    } catch {
      self.error = "Couldn’t save outcomes: \(error.localizedDescription)"
      return false
    }
  }

  func saveProject(_ name: String, replacing previous: String? = nil) -> Bool {
    guard !name.isEmpty, !work.projects.contains(where: {
      $0.id != previous && $0.id.localizedCaseInsensitiveCompare(name) == .orderedSame
    }) else {
      error = "Choose a different project name."
      return false
    }
    var next = work
    var links = next.projectLinks ?? [:]
    let existing = previous.flatMap { links.removeValue(forKey: $0) } ?? []
    if let previous {
      if let brief = next.briefs?.removeValue(forKey: previous) { next.briefs?[name] = brief }
      for index in next.items.indices where next.items[index].project == previous {
        next.items[index].project = name
      }
    }
    links[name] = existing
    next.projectLinks = links
    let key = previous.flatMap { projectDraftKey($0) }
    if let key, pendingCreation?.key == key {
      error = "Finish opening this project’s chat before renaming it."
      return false
    }
    guard saveWork(next) else { return false }
    if let key {
      cache.projectDrafts[key]?.name = name
      saveObservation()
    }
    return true
  }

  func saveLinks(_ links: [ConversationRef], for name: String) -> Bool {
    guard !name.isEmpty else { return false }
    var next = work
    var projects = next.projectLinks ?? [:]
    projects[name] = links
    next.projectLinks = projects
    return saveWork(next)
  }

  func prepareBriefChat(for project: ConversationProject, agent: String, draft request: DispatchDraft)
    async throws -> String
  {
    let name = project.id
    guard !request.isEmpty,
      let owner = currentUser?.userId, !name.isEmpty,
      projectAgents.contains(where: { $0.id == agent }),
      work.projects.contains(where: { $0.id == name }) else {
      throw DispatchFailure(message: "Check the project and recipient before sending.")
    }
    let id = try await create(agent: agent)
    guard let chat = chatsById[id], owns(chat), chat.agent == agent, currentUser?.userId == owner,
      let current = work.projects.first(where: { $0.id == name }),
      current.brief == project.brief, current.items == project.items, current.links == project.links,
      draft(id).isEmpty, pending(id) == nil, !current.conversations.contains(ConversationRef(chat)) else {
      throw DispatchFailure(message: "Couldn’t verify a new private chat for this project. Nothing sent.")
    }
    guard saveLinks(current.links + [ConversationRef(chat)], for: name) else {
      throw DispatchFailure(message: error)
    }
    updateDraft(id, request)
    return id
  }

  func saveBrief(_ brief: ProjectBrief, for name: String) -> Bool {
    guard brief.valid, !name.isEmpty, let project = work.projects.first(where: { $0.id == name }) else {
      error = "Reopen this project before saving."
      return false
    }
    var next = work
    var briefs = work.briefs ?? [:]
    briefs[name] = brief.isEmpty ? nil : brief
    next.briefs = briefs
    var links = next.projectLinks ?? [:]
    links[name] = project.links
    next.projectLinks = links
    return saveWork(next)
  }

  func removeEmptyProject(_ name: String) -> Bool {
    guard work.projectLinks?[name]?.isEmpty == true, work.briefs?[name] == nil,
      !work.items.contains(where: { $0.project == name }) else { return false }
    var next = work
    let key = projectDraftKey(name)
    if let key, !draft(key).isEmpty || pendingCreation?.key == key {
      error = "Send or clear this project’s draft before removing the project."
      return false
    }
    next.projectLinks?[name] = nil
    guard saveWork(next) else { return false }
    if let key {
      cache.projectDrafts[key] = nil
      cache.drafts[key] = nil
      saveObservation()
    }
    return true
  }

  @discardableResult
  func saveOutcome(_ item: TrackedOutcome, accepting suggestion: String? = nil) -> Bool {
    var next = work
    if let index = next.items.firstIndex(where: { $0.id == item.id }) {
      next.items[index] = item
    } else {
      next.items.insert(item, at: 0)
    }
    if let suggestion { next.dismissed.insert(suggestion) }
    return saveWork(next)
  }

  func removeOutcome(_ item: TrackedOutcome) -> Bool {
    var next = work
    next.items.removeAll { $0.id == item.id }
    return saveWork(next)
  }

  func keepExploring(_ key: String) {
    var next = work
    next.dismissed.insert(key)
    _ = saveWork(next)
  }

  func suggestion(in snapshot: DispatchSnapshot) -> (key: String, title: String)? {
    let chat = snapshot.chat
    guard chat.isChat, !snapshot.isBusy, let last = snapshot.messages.last(where: \.isDialogue),
      let title = last.suggestedOutcome else { return nil }
    let key = "\(chat.id)/\(chat.createdAt)/\(last.id)"
    guard !work.dismissed.contains(key),
      !tracking(chat).contains(where: { $0.title == title }) else { return nil }
    return (key, title)
  }

  func fork(for id: String) -> ConversationFork? {
    guard let fork = cache.forks[id] else { return nil }
    if let destination = fork.destination {
      guard let chat = destination.resolve(in: chatsById), chat.agent == fork.agent,
        chat.ownerUserId == fork.owner, chat.visibility == "private" else { return nil }
    } else if newChat?.key != id { return nil }
    return fork
  }

  func branches(of chat: DispatchChat) -> [DispatchChat] {
    guard !cache.forks.isEmpty else { return [] }
    let index = chatsById
    return cache.forks.values.compactMap { fork in
      fork.source == ConversationRef(chat) ? fork.destination?.resolve(in: index) : nil
    }.sorted(by: Self.newestFirst)
  }

  private func owns(_ chat: DispatchChat) -> Bool {
    guard let user = currentUser?.userId else { return false }
    return chat.visibility == "private" && chat.ownerUserId == user && chat.addressable != false
  }

  func canFork(_ chat: DispatchChat) -> Bool {
    chat.isChat && owns(chat) && creatableAgents.contains {
      $0.id == chat.agent && $0.capabilities?.attachments != false
    }
  }

  func beginFork(_ chat: DispatchChat, through message: DispatchMessage) throws -> String {
    guard !hasNewDraft, pendingCreation == nil, !creating else {
      throw DispatchFailure(message: "Finish the current draft first. Tap + above the chat list to resume it.")
    }
    guard let user = currentUser?.userId, canFork(chat),
      let listed = ConversationRef(chat).resolve(in: chatsById), owns(listed), listed.agent == chat.agent,
      let snapshot = snapshot(chat.id), snapshot.chat == chat, message.isDialogue,
      let end = snapshot.messages.firstIndex(where: { $0.id == message.id && $0.text == message.text && $0.isDialogue })
    else { throw DispatchFailure(message: "Reopen the conversation before forking.") }
    let key = UUID().uuidString.lowercased()
    let fork = try ConversationFork(from: snapshot, through: end, owner: user, previous: fork(for: chat.id))
    var next = cache
    next.newChat = DispatchCreation(agent: chat.agent, key: key)
    next.forks[key] = fork
    try replaceCache(next)
    return key
  }

  func discardFork(_ key: String) throws {
    guard newChat?.key == key, pendingCreation == nil, !creating, cache.forks[key] != nil else {
      throw DispatchFailure(message: "This fork is already being opened.")
    }
    var next = cache
    next.newChat = nil
    next.drafts[key] = nil
    next.forks[key] = nil
    try replaceCache(next)
  }

  private func replaceCache(_ next: ChatCache) throws {
    guard let account, !changingAccount else { throw DispatchFailure(message: "Connect to Dispatch first.") }
    try cacheWrites.sync { try next.save(for: account) }
    cache = next
  }

  // The local draft and the eventual create request share a stable, account-local key.
  func beginChatDraft() -> String? {
    if hasNewDraft { return newChat?.key }
    guard let agent = creatableAgents.first else { return nil }
    let key = newChat?.key ?? UUID().uuidString.lowercased()
    cache.newChat = DispatchCreation(agent: agent.id, key: key)
    return key
  }

  var projectAgents: [DispatchAgent] {
    creatableAgents.filter { $0.capabilities?.attachments != false }
  }

  func projectDraftKey(_ name: String) -> String? {
    cache.projectDrafts.first { $0.value.name == name }?.key
  }

  func projectDraft(for key: String) -> ProjectDraft? { cache.projectDrafts[key] }

  func chatDraft(for key: String) -> DispatchCreation? {
    if let project = projectDraft(for: key) { return DispatchCreation(agent: project.agent, key: key) }
    return newChat?.key == key ? newChat : nil
  }

  func beginProjectDraft(_ name: String) -> String? {
    guard let owner = currentUser?.userId, !name.isEmpty, let agent = projectAgents.first,
      let project = work.projects.first(where: { $0.id == name }) else {
      error = "Connect to an agent that accepts project context."
      return nil
    }
    if let key = projectDraftKey(name) {
      if pendingCreation?.key != key {
        cache.projectDrafts[key]?.context = nil
        if draft(key).isEmpty { cache.projectDrafts[key]?.agent = agent.id }
      }
      return key
    }
    // Keep the project available even if its last outcome moves to another project.
    if work.projectLinks?[name] == nil && !saveLinks(project.links, for: name) { return nil }
    let key = UUID().uuidString.lowercased()
    cache.projectDrafts[key] = ProjectDraft(name: name, owner: owner, agent: agent.id)
    return key
  }

  func prepareProjectContext(for key: String) async {
    guard let draft = projectDraft(for: key), pendingCreation?.key != key,
      let project = work.projects.first(where: { $0.id == draft.name }),
      let context = await project.context(using: self), projectDraft(for: key)?.name == draft.name,
      pendingCreation?.key != key else { return }
    cache.projectDrafts[key]?.context = context
  }

  func chooseAgent(_ agent: String, for key: String) {
    guard cache.forks[key] == nil, pendingCreation?.key != key else { return }
    if projectDraft(for: key) != nil {
      guard projectAgents.contains(where: { $0.id == agent }) else { return }
      cache.projectDrafts[key]?.agent = agent
    } else {
      guard newChat?.key == key, creatableAgents.contains(where: { $0.id == agent }) else { return }
      cache.newChat = DispatchCreation(agent: agent, key: key)
    }
    if !draft(key).isEmpty { saveObservation() }
  }

  func create(agent: String, retry: DispatchCreation? = nil, fromDraft: DispatchCreation? = nil)
    async throws -> String
  {
    guard !changingAccount, connected else {
      throw DispatchFailure(message: "Connect to Dispatch first.")
    }
    guard !creating else {
      throw DispatchFailure(message: "A conversation is already being created.")
    }
    guard retry == cache.creation, retry == nil || retry?.agent == agent else {
      throw DispatchFailure(message: "Finish opening the pending conversation in Chats first.")
    }
    if let fromDraft {
      guard retry == nil, fromDraft == chatDraft(for: fromDraft.key), fromDraft.agent == agent,
        !draft(fromDraft.key).isEmpty, let target = creatableAgents.first(where: { $0.id == agent }),
        draft(fromDraft.key).attachments.isEmpty || target.capabilities?.attachments != false
      else { throw DispatchFailure(message: "Check the draft and chosen agent before sending.") }
    }
    creating = true
    defer { creating = false }
    let creation = retry ?? fromDraft ?? DispatchCreation(agent: agent, key: UUID().uuidString.lowercased())
    if let fork = cache.forks[creation.key] {
      guard fork.owner == currentUser?.userId, fork.agent == agent,
        retry != nil || fork.source.resolve(in: chatsById).map({ $0.agent == agent && canFork($0) }) == true,
        !draft(creation.key).text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      else { throw DispatchFailure(message: "Check the original private chat and add a message before sending.") }
    }
    let project = projectDraft(for: creation.key)
    if let project {
      guard project.owner == currentUser?.userId, project.agent == agent, project.context != nil,
        projectAgents.contains(where: { $0.id == agent }),
        work.projects.contains(where: { $0.id == project.name }) else {
        throw DispatchFailure(message: "Check the project and recipient before sending.")
      }
    }
    let existing = Set(cache.chats.map(\.id))
    cache.creation = creation
    try await saveCache()
    let id: String
    do { id = try await openChat(creation) } catch {
      if retry == nil, let status = (error as? DispatchFailure)?.status, (400..<500).contains(status)
      {
        cache.creation = nil
        saveObservation()
      }
      throw error
    }
    if retry == nil && (existing.contains(id) || cache.snapshots[id]?.messages.isEmpty == false) {
      cache.creation = nil
      try persist()
      throw DispatchFailure(message: "The server returned an existing chat. No new conversation started.")
    }

    if retry != nil, let project {
      let snapshot = try await readSnapshot(id)
      guard let chat = chatsById[id], ConversationRef(snapshot.chat) == ConversationRef(chat),
        owns(snapshot.chat), snapshot.chat.agent == project.agent, snapshot.messages.isEmpty,
        !snapshot.isBusy, snapshot.readOnly == nil, snapshot.readOnlyReason == nil else {
        cache.creation = nil
        try persist()
        throw DispatchFailure(message: "Couldn’t recover an empty private chat. Your project draft is saved.")
      }
    }

    // A recovered creation only opens the draft. Sending still needs an explicit tap.
    var next = cache
    next.creation = nil
    if chatDraft(for: creation.key) == creation {
      guard let chat = next.chats.first(where: { $0.id == id }),
        chat.agent == creation.agent, chat.addressable != false,
        id != creation.key, next.snapshots[id]?.readOnly == nil,
        next.snapshots[id]?.readOnlyReason == nil else {
        throw DispatchFailure(message: "Couldn’t verify the new chat can receive messages.")
      }
      guard pending(id) == nil, draft(id).isEmpty else {
        throw DispatchFailure(message: "This chat already has a draft. Resolve it before retrying.")
      }
      if var fork = next.forks.removeValue(forKey: creation.key) {
        guard owns(chat), fork.owner == currentUser?.userId, chat.id != fork.source.id,
          next.snapshots[id]?.messages.isEmpty != false else {
          throw DispatchFailure(message: "Couldn’t verify an empty private chat for this fork.")
        }
        fork.destination = ConversationRef(chat)
        next.forks[id] = fork
      }
      var input = next.drafts.removeValue(forKey: creation.key) ?? DispatchDraft()
      if let project, let context = project.context {
        guard chat.isChat, owns(chat), project.owner == currentUser?.userId,
          chat.capabilities?.attachments != false, next.snapshots[id]?.messages.isEmpty != false,
          let current = work.projects.first(where: { $0.id == project.name }) else {
          throw DispatchFailure(message: "Couldn’t verify a private chat for this project. Nothing sent.")
        }
        let ref = ConversationRef(chat)
        if !current.links.contains(ref), !saveLinks(current.links + [ref], for: project.name) {
          throw DispatchFailure(message: error)
        }
        input.attachments.insert(DispatchAttachment(name: "Project context.txt", mimeType: "text/plain",
          data: Data(context.utf8).base64EncodedString()), at: 0)
        next.projectDrafts[creation.key] = nil
      } else {
        next.newChat = nil
      }
      next.drafts[id] = input
    }
    try replaceCache(next)
    return id
  }

  private func openChat(_ creation: DispatchCreation) async throws -> String {
    let data = try await post("/api/chats", body: JSONEncoder().encode(creation))
    let chat = try JSONDecoder().decode(DispatchChat.self, from: data)
    guard chat.agent == creation.agent, !chat.id.isEmpty else {
      throw DispatchFailure(message: "Couldn’t verify the new conversation.")
    }
    if !cache.chats.contains(where: { $0.id == chat.id }) { cache.chats.insert(chat, at: 0) }
    return chat.id
  }

  func newComparison(_ first: String, _ second: String) async throws -> DispatchComparison {
    guard first != second, !creating, connected else {
      throw DispatchFailure(message: "Select two available agents.")
    }
    let pair = DispatchComparison(id: UUID().uuidString.lowercased(), firstAgent: first, secondAgent: second)
    cache.comparisons.insert(pair, at: 0)
    try persist()
    return try await openComparison(pair)
  }

  func openComparison(_ pair: DispatchComparison) async throws -> DispatchComparison {
    guard let index = cache.comparisons.firstIndex(where: { $0.id == pair.id }) else {
      throw DispatchFailure(message: "This comparison is unavailable.")
    }
    if cache.comparisons[index].secondChat != nil { return cache.comparisons[index] }
    guard !creating, connected else { throw DispatchFailure(message: "Connect to Dispatch first.") }
    creating = true
    defer { creating = false }
    // Stable creation keys also recover a partially created pair after a relaunch.
    if cache.comparisons[index].firstChat == nil {
      let id = try await openChat(DispatchCreation(agent: pair.firstAgent, key: pair.id + "-1"))
      cache.comparisons[index].firstChat = id
      try persist()
    }
    let id = try await openChat(DispatchCreation(agent: pair.secondAgent, key: pair.id + "-2"))
    cache.comparisons[index].secondChat = id
    try persist()
    return cache.comparisons[index]
  }

  func sendBoth(_ pair: DispatchComparison) async {
    guard let first = pair.firstChat, let second = pair.secondChat, connected,
      !changingAccount, cache.pending[first] == nil, cache.pending[second] == nil,
      !sending.contains(first), !sending.contains(second) else { return }
    let input = draft(pair.id)
    guard !input.isEmpty else { return }
    // Journal both independent request identities before either request leaves the phone.
    for id in [first, second] {
      cache.pending[id] = DispatchPending(requestId: UUID().uuidString.lowercased(), draft: input)
    }
    cache.drafts.removeValue(forKey: pair.id)
    do { try persist() } catch {
      cache.drafts[pair.id] = input
      cache.pending.removeValue(forKey: first)
      cache.pending.removeValue(forKey: second)
      self.error = error.localizedDescription
      return
    }
    async let left: Void = send(first, paired: true)
    async let right: Void = send(second, paired: true)
    _ = await (left, right)
  }

  func send(_ id: String, paired: Bool = false) async {
    guard !changingAccount, !sending.contains(id), connected else { return }
    sending.insert(id)
    sendErrors[id] = nil
    defer { sending.remove(id) }
    var pending =
      cache.pending[id]
      ?? DispatchPending(requestId: UUID().uuidString.lowercased(), draft: draft(id))
    guard !pending.draft.isEmpty else { return }
    if let fork = cache.forks[id], let history = fork.history {
      guard let chat = fork.destination?.resolve(in: chatsById), owns(chat),
        chat.agent == fork.agent, currentUser?.userId == fork.owner,
        !pending.draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      else {
        error = "Verify the private fork and add a message before sending."
        return
      }
      if cache.pending[id] == nil {
        var outgoingDraft = pending.draft
        outgoingDraft.attachments.insert(history, at: 0)
        pending = DispatchPending(requestId: pending.requestId, draft: outgoingDraft)
      }
    }
    let hadUncertainAttempt = pending.uncertain
    let lastSubmission = max(snapshot(id)?.turns?.last?.submissionId ?? 0,
      outgoing[id]?.last?.submissionId ?? 0)
    var message = OutgoingMessage(id: pending.requestId, draft: pending.draft,
      afterSubmission: lastSubmission, previousCount: snapshot(id)?.messages.count ?? 0)
    if !hadUncertainAttempt { outgoing[id, default: []].append(message) }
    do {
      // Save the immutable payload before starting an operation whose response may be lost.
      pending.uncertain = true
      cache.pending[id] = pending
      try await saveCache()
      struct Input: Encodable {
        let requestId: String
        let text: String
        let attachments: [DispatchAttachment]
      }
      let input = Input(
        requestId: pending.requestId, text: pending.draft.text,
        attachments: pending.draft.attachments)
      let data = try await post(
        "/api/chats/\(Self.segment(id))/messages", body: JSONEncoder().encode(input))
      struct Receipt: Decodable { let submissionId: Int }
      let receipt = try JSONDecoder().decode(Receipt.self, from: data)
      guard receipt.submissionId > 0 else { throw DispatchFailure(message: "Invalid delivery receipt.") }
      noteChatActivity(id)
      message.submissionId = receipt.submissionId
      outgoing[id]?.removeAll { $0.id == message.id }
      let visible = snapshot(id).map { message.appears(in: $0, userId: currentUser?.userId) } ?? false
      if !visible {
        outgoing[id, default: []].append(message)
      }
      cache.pending.removeValue(forKey: id)
      if cache.forks[id]?.history != nil {
        cache.forks[id]?.history = nil
        cache.drafts[id] = DispatchDraft()
      } else if cache.drafts[id] == pending.draft { cache.drafts[id] = DispatchDraft() }
      stopNoticedChatId = nil
      try await saveCache()
      error = ""
    } catch {
      outgoing[id]?.removeAll { $0.id == message.id && $0.submissionId == nil }
      if !paired, !hadUncertainAttempt, let status = (error as? DispatchFailure)?.status,
        (400..<500).contains(status)
      {
        cache.pending.removeValue(forKey: id)
        saveObservation()
      }
      sendErrors[id] = error.localizedDescription
      self.error = error.localizedDescription
    }
  }

  func stop(_ id: String) async {
    guard !stopping.contains(id) else { return }
    stopping.insert(id)
    defer { stopping.remove(id) }
    do {
      _ = try await post("/api/chats/\(Self.segment(id))/stop", body: Data("{}".utf8))
      stopNoticedChatId = id
    } catch {
      self.error = error.localizedDescription
    }
  }

  func artifactData(_ artifact: DispatchArtifact, chat: String) async throws -> Data {
    guard let connection else { throw DispatchFailure(message: "Connect to Dispatch first.") }
    let path = "/api/chats/\(Self.segment(chat))/artifacts/\(Self.segment(artifact.id))"
    let data = try await connection.data(path)
    guard self.connection === connection else { throw CancellationError() }
    return data
  }

  func artifact(_ artifact: DispatchArtifact, chat: String) async throws -> URL {
    let data = try await artifactData(artifact, chat: chat)
    return try Self.previewFile(data, name: artifact.name)
  }

  static func previewFile(_ data: Data, name: String) throws -> URL {
    let directory = URL.temporaryDirectory.appending(
      path: UUID().uuidString, directoryHint: .isDirectory)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let component = (name as NSString).lastPathComponent
    let filename = ["", ".", "..", "/"].contains(component) ? "Attachment" : component
    let url = directory.appending(component: filename)
    try data.write(
      to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    return url
  }
}
