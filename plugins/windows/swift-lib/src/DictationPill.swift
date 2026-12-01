import AppKit
import SwiftUI

/// The dictation pill's sizes. The panel is only as large as what it shows, so the rest of the
/// screen keeps its clicks.
enum DictationPillLayout {
  static let pillHeight: CGFloat = 36
  static let gap: CGFloat = 8
  /// Room around the content for its shadow.
  static let inset: CGFloat = 12
  static let screenMargin: CGFloat = 10
  static let pillWidth: CGFloat = 236
  static let captionWidth: CGFloat = 420
  static let captionHeight: CGFloat = 62
  static let noticeWidth: CGFloat = 300
  static let noticeHeight: CGFloat = 104

  static func showsCaption(_ dictation: FloatingDictationPayload) -> Bool {
    dictation.notice == nil && dictation.previewEnabled && dictation.phase == "recording"
      && !(dictation.text.isEmpty && dictation.partial.isEmpty)
  }

  static func containerSize(for dictation: FloatingDictationPayload) -> NSSize {
    if dictation.notice != nil {
      return NSSize(width: noticeWidth + inset * 2, height: noticeHeight + inset * 2)
    }
    if showsCaption(dictation) {
      return NSSize(
        width: captionWidth + inset * 2, height: pillHeight + gap + captionHeight + inset * 2)
    }
    return NSSize(width: pillWidth + inset * 2, height: pillHeight + inset * 2)
  }
}

private enum PillColor {
  static let surface = Color(red: 0.184, green: 0.204, blue: 0.192)
  static let text = Color(red: 0.961, green: 0.953, blue: 0.925)
  static let sage = Color(red: 0.663, green: 0.722, blue: 0.639)
  static let muted = Color(red: 0.788, green: 0.824, blue: 0.769)
  static let cloud = Color(red: 0.890, green: 0.698, blue: 0.235)
  static let stroke = Color.white.opacity(0.10)
}

struct DictationPillView: View {
  let dictation: FloatingDictationPayload
  let amplitude: Double
  let action: (String) -> Void

  var body: some View {
    VStack(spacing: DictationPillLayout.gap) {
      Spacer(minLength: 0)
      if let notice = dictation.notice {
        DictationNoticeCard(notice: notice, action: action)
      } else {
        if DictationPillLayout.showsCaption(dictation) {
          DictationCaption(text: dictation.text, partial: dictation.partial)
        }
        DictationPill(dictation: dictation, amplitude: amplitude, action: action)
      }
    }
    .padding(DictationPillLayout.inset)
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
    .environment(\.colorScheme, .dark)
  }
}

private struct DictationPill: View {
  let dictation: FloatingDictationPayload
  let amplitude: Double
  let action: (String) -> Void
  @State private var showsPolishLabel = false

  private var listening: Bool { dictation.phase == "recording" || dictation.phase == "starting" }
  private var handsFree: Bool { listening && dictation.latched == true }
  private var polishing: Bool { dictation.phase == "transcribing" && dictation.polishing == true }

  var body: some View {
    HStack(spacing: 9) {
      if handsFree {
        PillIconButton(systemName: "xmark", label: "Cancel dictation") { action("cancel") }
      }
      if showsCloudMark {
        CloudMark()
      }
      if listening {
        PillWaveform(amplitude: dictation.phase == "recording" ? amplitude : 0)
          .accessibilityLabel(dictation.phase == "starting" ? "Starting" : "Listening")
        if handsFree {
          HandsFreeClock(startedAtMs: dictation.startedAtMs ?? 0)
        }
      } else if polishing && showsPolishLabel {
        Text(polishLabel)
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(PillColor.text)
          .lineLimit(1)
          .fixedSize()
        BreathingDots(size: 4)
      } else {
        BreathingDots(size: 5)
          .accessibilityLabel("Finishing")
      }
      if handsFree {
        Button(action: { action("finish") }) {
          Text("Done")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(PillColor.surface)
            .padding(.horizontal, 11)
            .frame(height: 26)
            .background(Capsule().fill(PillColor.text))
        }
        .buttonStyle(.plain)
        .help("Finish dictation")
      }
    }
    .padding(.horizontal, handsFree ? 5 : 16)
    .frame(height: DictationPillLayout.pillHeight)
    .frame(minWidth: 112)
    .background(Capsule().fill(PillColor.surface))
    .overlay(Capsule().strokeBorder(PillColor.stroke, lineWidth: 0.5))
    .shadow(color: .black.opacity(0.28), radius: 9, y: 4)
    .animation(.easeOut(duration: 0.16), value: handsFree)
    .animation(.easeOut(duration: 0.16), value: showsPolishLabel)
    .task(id: polishing) {
      showsPolishLabel = false
      guard polishing else { return }
      // A quick polish never changes the pill; a slow one says who has the words.
      try? await Task.sleep(nanoseconds: 400_000_000)
      if !Task.isCancelled { showsPolishLabel = true }
    }
  }

  /// The cloud mark shows only while something is leaving this Mac at this very step.
  private var showsCloudMark: Bool {
    if listening { return dictation.cloudSpeech == true }
    if polishing { return dictation.polisher?.cloud == true }
    return false
  }

  private var polishLabel: String {
    guard let polisher = dictation.polisher else { return "Polishing" }
    return polisher.cloud ? "Polishing with \(polisher.label)" : "Polishing on this Mac"
  }
}

private struct DictationCaption: View {
  let text: String
  let partial: String

  var body: some View {
    (Text(text).foregroundStyle(PillColor.text)
      + Text(text.isEmpty || partial.isEmpty ? "" : " ")
      + Text(partial).foregroundStyle(PillColor.text.opacity(0.55)))
      .font(.system(size: 14))
      .lineSpacing(3)
      .lineLimit(2)
      .truncationMode(.head)
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.horizontal, 15)
      .padding(.vertical, 10)
      .frame(width: DictationPillLayout.captionWidth)
      .background(
        RoundedRectangle(cornerRadius: 15, style: .continuous).fill(PillColor.surface.opacity(0.96))
      )
      .shadow(color: .black.opacity(0.22), radius: 8, y: 3)
      .accessibilityAddTraits(.updatesFrequently)
  }
}

private struct DictationNoticeCard: View {
  let notice: FloatingDictationNoticePayload
  let action: (String) -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .top, spacing: 8) {
        Text(notice.title)
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(PillColor.text)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 0)
        PillIconButton(systemName: "xmark", label: "Dismiss") { action("dismiss") }
          .padding(.top, -4)
          .padding(.trailing, -6)
      }
      if let body = notice.body {
        Text(body)
          .font(.system(size: 12))
          .foregroundStyle(PillColor.muted)
          .lineLimit(3)
          .fixedSize(horizontal: false, vertical: true)
      }
      if notice.copy == true {
        Button(action: { action("copy") }) {
          Text("Copy text")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(PillColor.surface)
            .padding(.horizontal, 11)
            .frame(height: 26)
            .background(Capsule().fill(PillColor.text))
        }
        .buttonStyle(.plain)
        .help("Copies the words on this Mac only")
        .padding(.top, 2)
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 12)
    .frame(width: DictationPillLayout.noticeWidth, alignment: .leading)
    .background(
      RoundedRectangle(cornerRadius: 14, style: .continuous).fill(PillColor.surface)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 14, style: .continuous)
        .strokeBorder(PillColor.stroke, lineWidth: 0.5)
    )
    .shadow(color: .black.opacity(0.28), radius: 9, y: 4)
    .accessibilityElement(children: .contain)
  }
}

private struct PillIconButton: View {
  let systemName: String
  let label: String
  let action: () -> Void
  @State private var hovered = false

  var body: some View {
    Button(action: action) {
      Image(systemName: systemName)
        .font(.system(size: 10, weight: .semibold))
        .foregroundStyle(PillColor.text)
        .frame(width: 26, height: 26)
        .background(Circle().fill(PillColor.text.opacity(hovered ? 0.18 : 0.10)))
    }
    .buttonStyle(.plain)
    .onHover { hovered = $0 }
    .accessibilityLabel(label)
    .help(label)
  }
}

private struct CloudMark: View {
  var body: some View {
    Image(systemName: "cloud")
      .font(.system(size: 11, weight: .semibold))
      .foregroundStyle(PillColor.cloud)
      .accessibilityLabel("Sent to a cloud provider")
      .help("Something leaves this Mac at this step")
  }
}

/// Nine bars that follow the voice; flat when nothing is heard.
private struct PillWaveform: View {
  let amplitude: Double
  private static let weights: [Double] = [0.35, 0.6, 0.85, 0.7, 1, 0.75, 0.9, 0.55, 0.3]

  var body: some View {
    TimelineView(.animation(minimumInterval: 1.0 / 30)) { context in
      let time = context.date.timeIntervalSinceReferenceDate
      HStack(spacing: 2) {
        ForEach(Self.weights.indices, id: \.self) { index in
          let wobble = 0.65 + 0.35 * sin(time * 9 + Double(index) * 1.7)
          let level = min(1, amplitude * 1.6) * Self.weights[index] * wobble
          Capsule()
            .fill(PillColor.text)
            .frame(width: 3, height: 4 + 15 * level)
        }
      }
      .frame(height: 20)
    }
  }
}

private struct BreathingDots: View {
  let size: CGFloat

  var body: some View {
    TimelineView(.animation(minimumInterval: 1.0 / 20)) { context in
      let time = context.date.timeIntervalSinceReferenceDate
      HStack(spacing: size) {
        ForEach(0..<3, id: \.self) { index in
          Circle()
            .fill(PillColor.text)
            .frame(width: size, height: size)
            .opacity(0.25 + 0.75 * (0.5 + 0.5 * sin(time * 7 - Double(index) * 1.1)))
        }
      }
    }
  }
}

private struct HandsFreeClock: View {
  let startedAtMs: Double

  var body: some View {
    TimelineView(.periodic(from: .now, by: 1)) { context in
      let seconds = max(0, Int(context.date.timeIntervalSince1970 - startedAtMs / 1000))
      Text(String(format: "%d:%02d", seconds / 60, seconds % 60))
        .font(.system(size: 12).monospacedDigit())
        .foregroundStyle(PillColor.sage)
    }
  }
}
