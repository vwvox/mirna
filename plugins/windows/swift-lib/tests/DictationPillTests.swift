import Cocoa
import SwiftUI
import XCTest

@testable import swift_lib

final class DictationPillTests: XCTestCase {
  private func dictation(
    phase: String = "recording", text: String = "", partial: String = "",
    preview: Bool = true, notice: FloatingDictationNoticePayload? = nil
  ) -> FloatingDictationPayload {
    var payload = FloatingDictationPayload(
      sessionId: "dictation", phase: phase, microphone: "Mic", text: text, partial: partial,
      previewEnabled: preview, previewUnavailable: false)
    payload.notice = notice
    return payload
  }

  func testThePillIsOnlyAsLargeAsWhatItShows() {
    XCTAssertEqual(
      DictationPillLayout.containerSize(for: dictation()), NSSize(width: 260, height: 60))
    XCTAssertEqual(
      DictationPillLayout.containerSize(for: dictation(text: "Hello")),
      NSSize(width: 444, height: 130))
    XCTAssertEqual(
      DictationPillLayout.containerSize(for: dictation(notice: .init(title: "Oops"))),
      NSSize(width: 324, height: 128))
  }

  func testLiveWordsShowOnlyWhileWordsArriveAndThePersonWantsThem() {
    XCTAssertFalse(DictationPillLayout.showsCaption(dictation()))
    XCTAssertTrue(DictationPillLayout.showsCaption(dictation(partial: "hel")))
    XCTAssertFalse(DictationPillLayout.showsCaption(dictation(text: "Hello", preview: false)))
    XCTAssertFalse(DictationPillLayout.showsCaption(dictation(phase: "transcribing", text: "Hi")))
  }

  func testAPayloadFromBeforeThePillStillDecodes() throws {
    let json = """
      {"sessionId":"a","phase":"recording","microphone":"Mic","text":"","partial":"",
       "previewEnabled":true,"previewUnavailable":false}
      """
    let payload = try JSONDecoder().decode(
      FloatingDictationPayload.self, from: Data(json.utf8))
    XCTAssertNil(payload.latched)
    XCTAssertNil(payload.notice)
  }

  /// Renders each state to a PNG when MIRNA_PILL_SNAPSHOTS names a folder, to look at by eye.
  @MainActor
  func testRendersEachStateForReview() throws {
    guard let folder = ProcessInfo.processInfo.environment["MIRNA_PILL_SNAPSHOTS"] else {
      throw XCTSkip("Set MIRNA_PILL_SNAPSHOTS to write the pictures.")
    }
    var handsFree = dictation()
    handsFree.latched = true
    handsFree.startedAtMs = (Date().timeIntervalSince1970 - 7) * 1000
    var cloud = dictation()
    cloud.cloudSpeech = true
    var polishing = dictation(phase: "transcribing")
    polishing.polishing = true
    polishing.polisher = .init(label: "DeepSeek", cloud: true)
    let states: [(String, FloatingDictationPayload, Double)] = [
      ("1-listening", dictation(), 0.6),
      ("2-hands-free", handsFree, 0.5),
      (
        "3-live-words",
        dictation(text: "So can we move the review to Friday at three and", partial: "bring the"),
        0.7
      ),
      ("4-cloud-speech", cloud, 0.5),
      ("5-finishing", dictation(phase: "transcribing"), 0),
      ("6-polishing", polishing, 0),
      (
        "7-notice",
        dictation(
          notice: .init(
            title: "Couldn't type into this field",
            body: "Your words are kept in Settings › Dictation.", copy: true)), 0
      ),
    ]
    for (name, payload, amplitude) in states {
      let size = DictationPillLayout.containerSize(for: payload)
      let view = DictationPillView(dictation: payload, amplitude: amplitude) { _ in }
        .frame(width: size.width, height: size.height)
        .background(Color(red: 0.86, green: 0.89, blue: 0.84))
      let renderer = ImageRenderer(content: view)
      renderer.scale = 2
      let image = try XCTUnwrap(renderer.nsImage)
      let tiff = try XCTUnwrap(image.tiffRepresentation)
      let png = try XCTUnwrap(
        NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]))
      try png.write(to: URL(fileURLWithPath: folder).appendingPathComponent("\(name).png"))
    }
  }
}
