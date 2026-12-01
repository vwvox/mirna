# Dictation (Android)

Type with your voice in any app, like the Mac's fn dictation. A small bubble sits above the
keyboard whenever a text field has focus: tap it to talk (tap again or Done to finish). Touch and
hold it to open the last 25 dictations (`Recent`, shown by `src/dictation/history-screen.tsx`),
each with Copy and Delete. Drag it to move it. The words are transcribed, tidied with the Mac's rules and typed
where the cursor is.

## How it works

- `DictationService` is an accessibility service. It watches which field has focus and whether
  the keyboard is up, and shows `Bubble` (an accessibility overlay, so it never takes focus).
- `DictationController` runs one dictation: `Recorder` (16 kHz mono; Android doesn't silence it,
  because the system binds accessibility services with the right to use the microphone),
  `Speech.trim` (drops silence; nothing is sent when no one spoke), `SpeechToText`, then `Refine`,
  then `FieldWriter`.
- `Refine` calls the same rules as the Mac through `DictationCore`, a JNI wrapper around
  `crates/dictation-core` (`crates/dictation-android`): the cleanup and voice-edit prompts, the
  6 s / 17 s deadlines and the checks a reply must pass. Writing styles per kind of app and the
  "Typed as spoken" notices match the Mac too.
- `FieldWriter` fits the words at the caret with the Mac's spacing and casing rules, writes them
  with `ACTION_SET_TEXT` into plain text boxes (and waits up to 0.6 s for Compose apps to show
  them), and pastes into anything else. If the field is gone, the words go on the clipboard.
- With Deepgram, `LiveTranscription` streams the audio over a WebSocket (`WebSocket.kt`, wss only)
  while the person speaks, so after they stop only the last moment is left to transcribe. If the
  stream fails or runs more than 5 s late, the recording is uploaded as before. While they speak,
  `Http.warm` also opens the connection to the polish provider (and to the speech provider when it
  doesn't stream), so no connection setup happens after they stop.
- Providers are called directly with the person's own keys (`Providers.kt`): OpenAI-style
  `/audio/transcriptions` (Groq, OpenAI, Mistral, Together, custom), Deepgram and ElevenLabs for
  speech; OpenAI-style chat, Anthropic and Gemini for polish. DeepSeek is asked not to think.
- The Dictionary (Settings › Dictionary, kept the same as the Mac's through the note sync) goes to
  the speech provider as hints: Deepgram key terms, the OpenAI-style `prompt` (not Mistral), and
  ElevenLabs `keyterms` (Scribe v2 and later, 100 at most; ElevenLabs charges about 20% more for
  them, and a refusal retries once without them). Cleanup is told to spell the terms as listed,
  and `dictation-core` applies the replacements whether cleanup is on or not.
- The app (`src/dictation/`) keeps the choices in the `mirna_dictation` app setting and hands them
  to the service with `configure` on launch and after every change. Keys stay in the app's secure
  store and are copied into a keystore-encrypted slot for the service. Choosing a provider here
  never changes how recordings are transcribed: those still go to the Mac.
- `DictationLog` writes content-free timing lines (`dictation_*`) to logcat and the phone's
  problem log, which syncs to the Mac.

## Building

`apps/mobile/scripts/build-android.sh` runs `scripts/build-dictation-core.sh` first, which builds
`libmirna_dictation.so` (arm64, a few seconds) into `android/src/main/jniLibs` (not committed).

## Testing on the emulator

Two hooks work only on the emulator (`Recorder.debugInputAllowed`), never on a phone:

- `debug-dictation-input.wav` (16 kHz mono) in `/sdcard/Android/data/app.mirna.mobile/files/`
  is played in real time instead of the microphone.
- `debug-dictation-config.json` in the same folder replaces the saved settings, keys inline, so
  dictation can point at a local stand-in for the providers at `http://10.0.2.2:<port>`.

`adb shell setprop log.tag.MirnaDictation DEBUG` adds a line per focus check. The stand-in server
and a runner that dictates into Contacts › Create contact are kept outside the repo in
`Mirna/reports/dictation-harness/android/`.
