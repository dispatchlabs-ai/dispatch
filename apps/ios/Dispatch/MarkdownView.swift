import SwiftUI

struct MarkdownBlock: Identifiable {
  enum Kind { case paragraph, heading, code, quote, listItem, table, rule }
  let id: String
  let kind: Kind
  var text = AttributedString()
  var label = ""
  var level = 0
  var children: [MarkdownBlock] = []
  var rows: [[AttributedString]] = []
}

private final class CachedMarkdownDocument {
  let document: MarkdownDocument
  init(_ document: MarkdownDocument) { self.document = document }
}

// Foundation parses Markdown; we cache parsed block trees so typing, scrolling, and
// SSE updates never re-parse unchanged multi-kilobyte agent reports.
struct MarkdownDocument {
  private static let cache: NSCache<NSString, CachedMarkdownDocument> = {
    let c = NSCache<NSString, CachedMarkdownDocument>()
    c.countLimit = 128
    return c
  }()

  static func parse(_ source: String) -> MarkdownDocument {
    let key = source as NSString
    if let hit = cache.object(forKey: key) { return hit.document }
    let built = MarkdownDocument(source)
    cache.setObject(CachedMarkdownDocument(built), forKey: key)
    return built
  }

  let blocks: [MarkdownBlock]
  private final class Node {
    let id: Int
    let kind: PresentationIntent.Kind
    var text = AttributedString()
    var children: [Node] = []
    var checkbox: (label: String, count: Int)?
    init(_ id: Int, _ kind: PresentationIntent.Kind) {
      self.id = id
      self.kind = kind
    }
  }
  init(_ source: String) {
    let parsed =
      (try? AttributedString(
        markdown: source,
        options: .init(
          failurePolicy: .returnPartiallyParsedIfPossible, appliesSourcePositionAttributes: true)))
      ?? AttributedString(source)
    let lines = source.components(separatedBy: .newlines)
    let root = Node(0, .paragraph)
    var nodes: [Int: Node] = [:]
    for run in parsed.runs {
      var parent = root
      for intent in (run.presentationIntent?.components ?? []).reversed() {
        if let node = nodes[intent.identity] {
          parent = node
        } else {
          let node = Node(intent.identity, intent.kind)
          nodes[intent.identity] = node
          parent.children.append(node)
          parent = node
        }
      }
      if parent.text.characters.isEmpty, run.inlinePresentationIntent == nil,
        let position = run.markdownSourcePosition,
        lines.indices.contains(position.startLine - 1)
      {
        let raw = String(
          decoding: lines[position.startLine - 1].utf8.dropFirst(position.startColumn - 1).prefix(
            4), as: UTF8.self
        ).lowercased()
        if ["[x]", "[x] ", "[x]\t", "[ ]", "[ ] ", "[ ]\t"].contains(raw) {
          parent.checkbox = (raw.hasPrefix("[x]") ? "☑" : "☐", raw.count)
        }
      }
      if parent === root {
        let node = Node(-root.children.count - 1, .paragraph)
        root.children.append(node)
        parent = node
      }
      var text = AttributedString(parsed[run.range])
      text.presentationIntent = nil
      if run.inlinePresentationIntent?.contains(.code) == true {
        text.font = .system(.body, design: .monospaced)
        text.backgroundColor = Color(.tertiarySystemFill)
      }
      if run.inlinePresentationIntent?.contains(.strikethrough) == true {
        text.strikethroughStyle = .single
      }
      if let url = run.link, url.scheme != "artifact" { text.link = Self.externalLink(url) }
      if let image = run.imageURL, image.scheme != "artifact" {
        text = AttributedString("Image: " + String(text.characters))
        text.link = Self.externalLink(image)
      }
      parent.text += text
    }
    blocks = Self.blocks(root)
  }
  private static func externalLink(_ url: URL) -> URL? {
    ["https", "http", "mailto"].contains(url.scheme?.lowercased() ?? "") ? url : nil
  }
  private static func blocks(_ parent: Node) -> [MarkdownBlock] {
    parent.children.flatMap { node -> [MarkdownBlock] in
      var block = MarkdownBlock(id: "b.\(node.id)", kind: .paragraph, text: node.text)
      switch node.kind {
      case .orderedList, .unorderedList: return blocks(node)
      case .header(let level):
        block = MarkdownBlock(id: block.id, kind: .heading, text: node.text, level: level)
      case .codeBlock(let language):
        block = MarkdownBlock(
          id: block.id, kind: .code,
          text: AttributedString(String(node.text.characters).trimmingCharacters(in: .newlines)),
          label: language ?? "Plain text")
      case .blockQuote: block = MarkdownBlock(id: block.id, kind: .quote, children: blocks(node))
      case .thematicBreak: block = MarkdownBlock(id: block.id, kind: .rule)
      case .listItem(let ordinal):
        var children = blocks(node)
        var label = parent.kind == .orderedList ? "\(ordinal)." : "•"
        if parent.kind == .unorderedList, let first = children.first, first.kind == .paragraph,
          let checkbox = node.children.first?.checkbox
        {
          label = checkbox.label
          let offset = min(checkbox.count, first.text.characters.count)
          children[0].text = AttributedString(
            first.text[first.text.characters.index(first.text.startIndex, offsetBy: offset)...])
        }
        block = MarkdownBlock(id: block.id, kind: .listItem, label: label, children: children)
      case .table(let columns):
        let rows = node.children.map { row in
          columns.indices.map { column in
            row.children.first { $0.kind == .tableCell(columnIndex: column) }?.text
              ?? AttributedString()
          }
        }
        block = MarkdownBlock(id: block.id, kind: .table, rows: rows)
      default: break
      }
      return [block]
    }
  }
}

// A publication and the reply that references it can be separate messages.
// Keep the cached Markdown independent of the conversation and account.
struct MarkdownArtifacts {
  let client: DispatchClient
  let chat: String
  let files: [String: DispatchArtifact]
  let preview: Binding<URL?>

  init(_ snapshot: DispatchSnapshot, client: DispatchClient, preview: Binding<URL?>) {
    self.client = client
    chat = snapshot.chat.id
    self.preview = preview
    var files: [String: DispatchArtifact] = [:]
    if snapshot.chat.capabilities?.artifacts != false {
      for message in snapshot.messages {
        for file in message.artifacts ?? [] { files["artifact:" + file.id] = file }
      }
    }
    self.files = files
  }

  @MainActor func open(_ file: DispatchArtifact) {
    Task {
      do { preview.wrappedValue = try await client.artifact(file, chat: chat) }
      catch is CancellationError { return }
      catch { client.error = error.localizedDescription }
    }
  }
}

extension EnvironmentValues {
  @Entry var markdownArtifacts: MarkdownArtifacts?
}

struct MarkdownText: View, Equatable {
  @Environment(\.markdownArtifacts) private var artifacts
  let source: String
  static func == (lhs: Self, rhs: Self) -> Bool { lhs.source == rhs.source }
  init(text: String) { source = text }
  var body: some View {
    MarkdownBlocks(blocks: MarkdownDocument.parse(source).blocks)
      .environment(\.openURL, OpenURLAction { url in
        guard url.scheme == "artifact" else { return .systemAction }
        guard let artifacts, let file = artifacts.files[url.absoluteString] else { return .discarded }
        artifacts.open(file)
        return .handled
      })
  }
}

private struct MarkdownContent: View {
  @Environment(\.markdownArtifacts) private var artifacts
  let text: AttributedString

  var body: some View {
    if text.runs.contains(where: { $0.imageURL != nil }) {
      VStack(alignment: .leading, spacing: 8) {
        ForEach(Array(text.runs[\.imageURL].enumerated()), id: \.offset) { part in
          let (url, range) = part.element
          let content = text[range]
          if let url {
            let alt = String(content.characters)
            if let artifacts, let file = artifacts.files[url.absoluteString] {
              MarkdownImage(artifacts: artifacts, file: file, alt: alt)
                .id([artifacts.client.account?.storageKey, artifacts.chat, file.id])
            } else {
              Label(alt.isEmpty ? "Image unavailable" : alt, systemImage: "photo")
                .foregroundStyle(.secondary)
            }
          } else {
            Text(AttributedString(content))
          }
        }
      }
    } else {
      Text(text)
    }
  }
}

private struct MarkdownImage: View {
  let artifacts: MarkdownArtifacts
  let file: DispatchArtifact
  let alt: String
  @State private var image: UIImage?
  @State private var loading = false
  @Environment(\.displayScale) private var scale

  var body: some View {
    Button {
      artifacts.open(file)
    } label: {
      if let image {
        Image(uiImage: image).resizable().scaledToFit()
          .frame(maxHeight: 520).clipShape(RoundedRectangle(cornerRadius: 12))
      } else if loading {
        ProgressView().frame(minHeight: 44)
      } else {
        Label(alt.isEmpty ? file.name : alt, systemImage: "arrow.down.doc")
      }
    }
    .accessibilityLabel(alt.isEmpty ? file.name : alt)
    .accessibilityHint("Opens the original file")
    .task(id: artifacts.client.connected) {
      guard image == nil, artifacts.client.connected, file.mimeType.hasPrefix("image/") else { return }
      loading = true
      defer { loading = false }
      let size = CGSize(width: 740 * scale, height: 520 * scale)
      guard let data = try? await artifacts.client.artifactData(file, chat: artifacts.chat),
        let original = UIImage(data: data),
        let thumbnail = await original.byPreparingThumbnail(ofSize: size),
        !Task.isCancelled else { return }
      image = thumbnail
    }
  }
}

private struct MarkdownBlocks: View {
  let blocks: [MarkdownBlock]
  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      ForEach(blocks) { block in render(block) }
    }.frame(maxWidth: .infinity, alignment: .leading)
  }
  private func render(_ block: MarkdownBlock) -> AnyView {
    switch block.kind {
    case .paragraph:
      return AnyView(
        MarkdownContent(text: block.text).font(.body).lineSpacing(4).textSelection(.enabled).fixedSize(
          horizontal: false, vertical: true))
    case .heading:
      return AnyView(
        MarkdownContent(text: block.text).font(
          block.level == 1 ? .title2.bold() : block.level == 2 ? .title3.bold() : .headline
        )
        .padding(.top, 8).textSelection(.enabled).accessibilityAddTraits(.isHeader))
    case .code:
      return AnyView(CodeBlockView(code: String(block.text.characters), language: block.label))
    case .quote:
      return AnyView(
        HStack(alignment: .top, spacing: 12) {
          Rectangle().fill(.secondary.opacity(0.4)).frame(width: 3)
          MarkdownBlocks(blocks: block.children)
        }.fixedSize(horizontal: false, vertical: true))
    case .listItem:
      return AnyView(
        HStack(alignment: .firstTextBaseline, spacing: 8) {
          Text(block.label).monospacedDigit().frame(minWidth: 24, alignment: .trailing)
          MarkdownBlocks(blocks: block.children)
        })
    case .table: return AnyView(MarkdownTable(rows: block.rows))
    case .rule: return AnyView(Divider().padding(.vertical, 4))
    }
  }
}

struct CopyTextButton: View {
  let text: String
  var label = "Copy"
  @State private var copied = false
  var body: some View {
    Button(copied ? "Copied" : label, systemImage: copied ? "checkmark" : "doc.on.doc") {
      UIPasteboard.general.string = text
      copied = UIPasteboard.general.string == text
    }.font(.caption).frame(minWidth: 44, minHeight: 36).accessibilityLabel(
      copied ? "Copied" : label
    )
    .onChange(of: text) { _, _ in copied = false }
  }
}

struct CodeBlockView: View {
  let code: String
  let language: String
  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack {
        Text(language.isEmpty ? "Plain text" : language).font(.caption).foregroundStyle(.secondary)
        Spacer()
        CopyTextButton(text: code, label: "Copy code")
      }
      .padding(.horizontal, 12)
      ScrollView(.horizontal) {
        Text(code).font(.system(.subheadline, design: .monospaced)).textSelection(.enabled)
          .fixedSize().padding(12)
      }.scrollIndicators(.visible)
    }.background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 12))
  }
}

private struct MarkdownTable: View {
  @Environment(\.pauseTranscriptFollowing) private var pauseFollowing
  @Environment(\.horizontalSizeClass) private var sizeClass
  let rows: [[AttributedString]]
  @State private var showsRows = false
  @ScaledMetric(relativeTo: .body) private var compactColumnWidth = 175
  @ScaledMetric(relativeTo: .body) private var regularColumnWidth = 220

  private var columnWidth: CGFloat {
    sizeClass == .regular ? regularColumnWidth : compactColumnWidth
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack {
        Label(
          showsRows ? "Table rows" : "Swipe to see columns",
          systemImage: showsRows ? "list.bullet" : "arrow.left.and.right"
        )
        .font(.caption).foregroundStyle(.secondary)
        Spacer()
        Button(showsRows ? "Columns" : "Read as rows") {
          pauseFollowing()
          showsRows.toggle()
        }.font(.caption).frame(minHeight: 36)
      }
      if showsRows {
        ForEach(Array(rows.dropFirst().enumerated()), id: \.offset) { _, row in
          VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(row.enumerated()), id: \.offset) { index, cell in
              VStack(alignment: .leading, spacing: 4) {
                if let head = rows.first, head.indices.contains(index) {
                  MarkdownContent(text: head[index]).font(.subheadline.bold())
                }
                MarkdownContent(text: cell).textSelection(.enabled)
              }
            }
          }.padding(12).frame(maxWidth: .infinity, alignment: .leading).background(
            Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10))
        }
      } else {
        ScrollView(.horizontal) {
          Grid(alignment: .topLeading, horizontalSpacing: 0, verticalSpacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.offset) { index, row in
              GridRow {
                ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                  MarkdownContent(text: cell).font(index == 0 ? .subheadline.bold() : .subheadline).textSelection(
                    .enabled
                  )
                  .frame(width: columnWidth, alignment: .topLeading).padding(12)
                  .background(index == 0 ? Color(.secondarySystemBackground) : Color.clear)
                }
              }
              Divider()
            }
          }
        }
        .scrollIndicators(.visible)
        .overlay(
          RoundedRectangle(cornerRadius: 10).strokeBorder(Color(.separator).opacity(0.4), lineWidth: 0.5)
        )
        .clipShape(RoundedRectangle(cornerRadius: 10))
      }
    }
  }
}
