import Cocoa
import SwiftRs

struct ClipboardSnapshot {
  private let items: [[(NSPasteboard.PasteboardType, Data)]]

  init?(_ pasteboard: NSPasteboard) {
    var items: [[(NSPasteboard.PasteboardType, Data)]] = []
    for item in pasteboard.pasteboardItems ?? [] {
      var representations: [(NSPasteboard.PasteboardType, Data)] = []
      for type in item.types {
        guard let data = item.data(forType: type) else { return nil }
        representations.append((type, data))
      }
      items.append(representations)
    }
    self.items = items
  }

  func write(to pasteboard: NSPasteboard) -> Bool {
    // AppKit binds items to a pasteboard after writing; a retry must use fresh objects.
    var copies: [NSPasteboardItem] = []
    for representations in items {
      let copy = NSPasteboardItem()
      for (type, data) in representations {
        guard copy.setData(data, forType: type) else { return false }
      }
      copies.append(copy)
    }
    return copies.isEmpty || pasteboard.writeObjects(copies)
  }
}

/// Copies a dictation the person asked to copy. It stays on this Mac (no Universal Clipboard)
/// and is marked concealed, so clipboard managers don't keep it.
@_cdecl("_dictation_copy_text")
public func dictationCopyText(text: SRString) -> Bool {
  let pasteboard = NSPasteboard.general
  pasteboard.prepareForNewContents(with: .currentHostOnly)
  let item = NSPasteboardItem()
  item.setString(text.toString(), forType: .string)
  item.setString("", forType: NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType"))
  return pasteboard.writeObjects([item])
}
