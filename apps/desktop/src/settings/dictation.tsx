import { Trans, useLingui } from "@lingui/react/macro";
import { useMutation, useQuery } from "@tanstack/react-query";
import { platform } from "@tauri-apps/plugin-os";
import { useShallow } from "zustand/react/shallow";

import { commands as dictation } from "@anlg/plugin-dictation";
import { commands as transcription } from "@anlg/plugin-transcription";
import { Button } from "@anlg/ui/components/ui/button";
import { Textarea } from "@anlg/ui/components/ui/textarea";

import { DictationEngineSettings } from "./dictation-engine";
import { DictationModelSettings } from "./dictation-models";
import { DictationWhereWordsGo } from "./dictation-privacy";
import { DictationShortcut } from "./dictation-shortcut";

import { useBillingAccess } from "~/auth/billing-context";
import { useDictationStatus } from "~/dictation/state";
import { AudioDeviceRow } from "~/settings/general/audio-settings";
import { SettingsPageTitle } from "~/settings/page-title";
import { PlanGate } from "~/settings/plan-gate";
import { useSetSettingValue } from "~/settings/queries";
import { SettingSwitchRow } from "~/settings/setting-row";
import { useConfigValue } from "~/shared/config";
import { useTabs } from "~/store/zustand/tabs";

export function SettingsDictation() {
  const { t } = useLingui();
  const { isPro } = useBillingAccess();
  const enabled = useConfigValue("dictation_enabled");
  const shortcut = useConfigValue("dictation_shortcut");
  const handsFree = useConfigValue("dictation_hands_free");
  const livePreview = useConfigValue("dictation_live_preview");
  const setLivePreview = useSetSettingValue("dictation_live_preview");
  const setEnabled = useSetSettingValue("dictation_enabled");
  const setHandsFree = useSetSettingValue("dictation_hands_free");
  const sounds = useConfigValue("dictation_sounds");
  const setSounds = useSetSettingValue("dictation_sounds");
  const microphone = useConfigValue("microphone_device");
  const setMicrophone = useSetSettingValue("microphone_device");
  const microphones = useQuery({
    queryKey: ["microphone-devices"],
    queryFn: async () => {
      const result = await transcription.listMicrophoneDevices();
      if (result.status === "error") throw new Error(result.error);
      return result.data;
    },
    enabled: isPro,
    refetchInterval: 3_000,
  });
  const status = useDictationStatus(
    useShallow((state) => ({
      phase: state.phase,
      error: state.error,
      ready: state.ready,
      retry: state.retry,
      cancel: state.cancel,
      lastTranscript: state.lastTranscript,
    })),
  );
  const openNew = useTabs((state) => state.openNew);
  // On this Mac only: never offered to other devices through Universal Clipboard.
  const copy = useMutation({
    mutationFn: async (transcript: string) => {
      const result = await dictation.copyDictationText(transcript);
      if (result.status === "error") throw new Error(result.error);
    },
  });

  return (
    <div className="flex flex-col gap-8">
      <SettingsPageTitle title={<Trans>Dictation</Trans>} />
      <PlanGate plan="pro" allowed={isPro}>
        <div className="flex flex-col gap-6">
          <p className="text-muted-foreground text-sm">
            <Trans>
              Hold your shortcut and speak into the focused text field in any
              app. Your words are typed when you let go.
            </Trans>
          </p>
          <DictationWhereWordsGo />
          <SettingSwitchRow
            title={<Trans>Enable dictation</Trans>}
            description={
              <Trans>
                Keep Mirna running to use your shortcut in other apps.
              </Trans>
            }
            checked={enabled}
            onChange={setEnabled}
          />
          <DictationShortcut shortcut={shortcut} />
          <AudioDeviceRow
            title={<Trans>Microphone</Trans>}
            description={
              <Trans>Choose the microphone that captures your voice.</Trans>
            }
            value={microphone}
            devices={microphones.data ?? []}
            onChange={setMicrophone}
          />
          <DictationModelSettings />
          <SettingSwitchRow
            title={<Trans>Show live words</Trans>}
            description={
              <Trans>
                Show words above the pill as you speak, when your speech
                provider streams them. With speech on this Mac, the words are
                typed when you let go. The final text is always transcribed in
                full.
              </Trans>
            }
            checked={livePreview}
            onChange={setLivePreview}
          />
          <SettingSwitchRow
            title={<Trans>Hands-free dictation</Trans>}
            description={
              handsFree ? (
                <Trans>
                  Press your shortcut to start, then press it again to finish.
                </Trans>
              ) : (
                <Trans>
                  Hold your shortcut while speaking, then release it to finish.
                </Trans>
              )
            }
            checked={handsFree}
            onChange={setHandsFree}
          />
          <SettingSwitchRow
            title={<Trans>Play sounds</Trans>}
            description={
              <Trans>
                A soft sound when Mirna starts listening and when it finishes.
              </Trans>
            }
            checked={sounds}
            onChange={setSounds}
          />
          <DictationEngineSettings />
          <p className="text-muted-foreground text-xs">
            {platform() === "linux" ? (
              <Trans>
                On Wayland, approve the shortcuts in your desktop's prompt. Use
                Control + Alt + Escape to cancel. On X11, press Escape to
                cancel. The target app must expose an editable accessibility
                field.
              </Trans>
            ) : (
              <Trans>
                Press Escape to cancel. Dictation stops after five minutes and
                pauses while Mirna records a meeting. If pressing fn opens the
                emoji picker or Apple Dictation, set "Press 🌐 key to" to "Do
                Nothing" in System Settings › Keyboard.
              </Trans>
            )}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              onClick={() =>
                openNew({ type: "settings", state: { tab: "permissions" } })
              }
            >
              <Trans>Permissions</Trans>
            </Button>
            <Button
              variant="outline"
              onClick={() =>
                openNew({ type: "settings", state: { tab: "transcription" } })
              }
            >
              <Trans>Language & transcription</Trans>
            </Button>
            <Button
              variant="outline"
              onClick={() =>
                openNew({ type: "settings", state: { tab: "dictionary" } })
              }
            >
              <Trans>Dictionary</Trans>
            </Button>
          </div>
          {enabled && (
            <div className="border-border rounded-lg border p-4" role="status">
              <p className="text-sm">
                {status.phase === "recording"
                  ? t`Listening…`
                  : status.phase === "transcribing"
                    ? t`Transcribing…`
                    : status.phase === "starting"
                      ? t`Starting microphone…`
                      : status.ready
                        ? t`Ready to dictate`
                        : t`Setting up dictation…`}
              </p>
              {status.error && (
                <p className="text-destructive mt-2 text-sm" role="alert">
                  {status.error}
                </p>
              )}
              {status.error && (
                <Button
                  className="mt-2"
                  variant="outline"
                  onClick={() =>
                    useDictationStatus.setState({ retry: status.retry + 1 })
                  }
                >
                  <Trans>Retry setup</Trans>
                </Button>
              )}
              {status.phase !== "idle" && (
                <Button
                  className="mt-2"
                  variant="outline"
                  onClick={() => status.cancel?.()}
                >
                  <Trans>Cancel dictation</Trans>
                </Button>
              )}
            </div>
          )}
          <label className="flex flex-col gap-2 text-sm">
            <span>
              <Trans>Try dictation</Trans>
            </span>
            <Textarea
              placeholder={t`Click here, then use your dictation shortcut.`}
            />
          </label>
          <p className="text-muted-foreground text-xs">
            <Trans>
              Dictation uses your microphone, speech model, languages, and
              dictionary. Temporary audio is deleted after transcription. Your
              last transcript stays in memory until dictation is disabled or
              Mirna closes.
            </Trans>
          </p>
          {status.lastTranscript && (
            <div className="flex flex-col gap-3">
              <h3 className="text-sm font-medium">
                <Trans>Last dictation</Trans>
              </h3>
              <p className="border-border rounded-lg border p-4 text-sm whitespace-pre-wrap">
                {status.lastTranscript}
              </p>
              <Button
                className="self-start"
                variant="outline"
                disabled={copy.isPending}
                onClick={() => copy.mutate(status.lastTranscript)}
              >
                {copy.isSuccess && copy.variables === status.lastTranscript ? (
                  <Trans>Copied</Trans>
                ) : (
                  <Trans>Copy last dictation</Trans>
                )}
              </Button>
              {copy.isError && (
                <p role="alert" className="text-destructive text-sm">
                  <Trans>
                    Could not copy the transcript. Select the text above to copy
                    it.
                  </Trans>
                </p>
              )}
            </div>
          )}
        </div>
      </PlanGate>
    </div>
  );
}
