import { Row, Spacer, useNativeState } from "@expo/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { useRef } from "react";

import { useMicrophonePermission } from "@/audio/microphone-permission";
import { useAuth } from "@/auth/context";
import {
  SettingsError,
  SettingsPage,
  SettingsRow,
} from "@/settings/components";
import { FieldGroup } from "@/settings/field-group";
import {
  Button,
  ListItem,
  Picker,
  Switch,
  Text,
  TextInput,
} from "@/settings/fields";
import { LANGUAGE_CODES, languageName } from "@/settings/languages";
import { usePreferences } from "@/settings/preferences";
import { providersFor } from "@/settings/providers-model";
import { useColors } from "@/settings/theme-provider";

import {
  clearRecentDictations,
  copyDictation,
  dictationStatus,
  openDictationAccessibility,
  openMirnaAppInfo,
  recentDictations,
} from "../../modules/dictation";
import type { AppKind, DictationChoices, WritingStyle } from "./model";
import { DictationProviderFields } from "./provider-section";
import { saveDictationChoices, useDictationChoices } from "./settings";

const STYLE_LABELS: Record<WritingStyle, string> = {
  formal: "Formal",
  casual: "Casual",
  veryCasual: "Very casual",
};

const APP_KINDS: { kind: AppKind; label: string }[] = [
  { kind: "personal", label: "Chats" },
  { kind: "work", label: "Work chat" },
  { kind: "email", label: "Email" },
  { kind: "other", label: "Everything else" },
];

function providerName(kind: "stt" | "llm", id: string | undefined) {
  return providersFor(kind).find((entry) => entry.id === id)?.name ?? id;
}

export function DictationSettings() {
  const Colors = useColors();
  const router = useRouter();
  const auth = useAuth();
  const account = auth.session?.user.id ?? null;
  const preferences = usePreferences();
  const choices = useDictationChoices();
  const queryClient = useQueryClient();
  const { permission, request } = useMicrophonePermission();
  const status = useQuery({
    queryKey: ["dictation-status"],
    queryFn: () => dictationStatus(),
    refetchInterval: 1500,
  });
  const recent = useQuery({
    queryKey: ["dictation-recent"],
    queryFn: () => recentDictations(),
    refetchInterval: 3000,
  });
  const save = useMutation({
    scope: { id: "dictation-settings" },
    mutationFn: (next: DictationChoices) => saveDictationChoices(account, next),
  });
  const update = (change: Partial<DictationChoices>) =>
    save.mutate({ ...choices, ...change });
  const instructions = useNativeState(choices.instructions);
  const instructionsDraft = useRef(choices.instructions);
  const trial = useNativeState("");

  const enabled = status.data?.enabled ?? false;
  const speechName = providerName("stt", choices.speech?.provider);
  const polishName = providerName("llm", choices.polish?.provider);
  const languages = [
    ...new Set([preferences.ai_language, ...LANGUAGE_CODES]),
  ].sort((a, b) => languageName(a).localeCompare(languageName(b)));

  if (status.data && !status.data.available)
    return (
      <SettingsPage title="Dictation">
        <FieldGroup.Section>
          <Text>Dictation in other apps is available on Android.</Text>
        </FieldGroup.Section>
      </SettingsPage>
    );

  return (
    <SettingsPage title="Dictation">
      <FieldGroup.Section>
        <Text>
          Type with your voice in any app. A small Mirna bubble sits above your
          keyboard: tap it and speak, then tap again; or hold it while you talk.
          Mirna types your words where your cursor is.
        </Text>
        {enabled ? (
          <>
            <Switch
              label="Show the bubble above the keyboard"
              value={choices.bubble}
              onValueChange={(bubble) => update({ bubble })}
              testID="dictation-bubble"
            />
            <SettingsRow
              title="Turn off in Android settings"
              onPress={() => openDictationAccessibility()}
            />
          </>
        ) : (
          <Button
            label="Turn on dictation"
            onPress={() => openDictationAccessibility()}
            testID="dictation-turn-on"
          />
        )}
        {!permission.data?.granted && (
          <SettingsRow
            title="Microphone"
            value="Allow microphone access"
            onPress={() => request.mutate()}
          />
        )}
        {enabled && (
          <FieldGroup.SectionFooter>
            <Text>
              If the bubble stops appearing, your phone may have paused Mirna to
              save battery: open App info, choose Battery, and allow Mirna to
              run in the background.
            </Text>
            <Button
              label="Open App info"
              variant="text"
              onPress={() => openMirnaAppInfo()}
            />
          </FieldGroup.SectionFooter>
        )}
        {!enabled && (
          <FieldGroup.SectionFooter>
            <Text>
              Android asks for Accessibility so Mirna can show the bubble and
              type into the field. Mirna reads only the field you’re typing in,
              and only while you dictate. If Android says the setting is
              restricted, open App info, tap ⋮, choose “Allow restricted
              settings”, then turn dictation on again.
            </Text>
            <Button
              label="Open App info"
              variant="text"
              onPress={() => openMirnaAppInfo()}
            />
          </FieldGroup.SectionFooter>
        )}
      </FieldGroup.Section>

      <FieldGroup.Section title="Speech to text">
        <DictationProviderFields
          step="speech"
          account={account}
          choice={choices.speech}
          onChoose={(speech) => update({ speech })}
        />
        <FieldGroup.SectionFooter>
          <Text>
            {choices.speech
              ? `Your voice goes to ${speechName} to be turned into text, with your own key. Groq is the fastest; OpenAI and ElevenLabs are the most accurate.`
              : "Choose where your voice is turned into text. Groq is the fastest and has a free tier; OpenAI and ElevenLabs are the most accurate."}
          </Text>
        </FieldGroup.SectionFooter>
      </FieldGroup.Section>

      <FieldGroup.Section title="Polish">
        <Switch
          label="Tidy up the words"
          value={choices.cleanup}
          onValueChange={(cleanup) => update({ cleanup })}
          testID="dictation-cleanup"
        />
        {(choices.cleanup || choices.voiceEdit) && (
          <DictationProviderFields
            step="polish"
            account={account}
            choice={choices.polish}
            onChoose={(polish) => update({ polish })}
          />
        )}
        <FieldGroup.SectionFooter>
          <Text>
            {choices.cleanup
              ? `Your words (not your voice) go to ${polishName ?? "the model you choose"} to drop filler words, fix punctuation and apply corrections like “no, actually…”, with the same rules as Mirna on your Mac. If it takes longer than 6 seconds, your words go in as spoken.`
              : "Your words go in exactly as transcribed."}
          </Text>
        </FieldGroup.SectionFooter>
      </FieldGroup.Section>

      <FieldGroup.Section title="Try it">
        <TextInput
          value={trial}
          placeholder="Tap here, then tap the bubble and speak"
          multiline
          numberOfLines={3}
          onChangeText={(value) => {
            trial.value = value;
          }}
          testID="dictation-try"
        />
      </FieldGroup.Section>

      <FieldGroup.Section title="Language">
        <Row alignment="center">
          <Text>Dictation language</Text>
          <Spacer flexible />
          <Picker
            selectedValue={choices.language}
            onValueChange={(language) => update({ language })}
            testID="dictation-language"
          >
            <Picker.Item
              value=""
              label={`Main language (${languageName(preferences.ai_language)})`}
            />
            {languages.map((code) => (
              <Picker.Item key={code} value={code} label={languageName(code)} />
            ))}
          </Picker>
        </Row>
        <SettingsRow
          title="Dictionary"
          value={
            preferences.personalization_dictionary_terms.length > 0
              ? `${preferences.personalization_dictionary_terms.length} terms`
              : "Names and terms to spell right"
          }
          onPress={() => router.push("/settings/dictionary")}
        />
        <FieldGroup.SectionFooter>
          <Text>Dictation listens for this one language, as on your Mac.</Text>
        </FieldGroup.SectionFooter>
      </FieldGroup.Section>

      <FieldGroup.Section title="Writing style">
        {APP_KINDS.map(({ kind, label }) => (
          <Row key={kind} alignment="center">
            <Text>{label}</Text>
            <Spacer flexible />
            <Picker
              selectedValue={choices.styles[kind]}
              onValueChange={(style) =>
                update({ styles: { ...choices.styles, [kind]: style } })
              }
            >
              {(Object.keys(STYLE_LABELS) as WritingStyle[]).map((style) => (
                <Picker.Item
                  key={style}
                  value={style}
                  label={STYLE_LABELS[style]}
                />
              ))}
            </Picker>
          </Row>
        ))}
        <FieldGroup.SectionFooter>
          <Text>
            How casually polished words are written, by the kind of app. Casual
            leaves off the last full stop; very casual writes in lower case, the
            way you’d text a friend.
          </Text>
        </FieldGroup.SectionFooter>
      </FieldGroup.Section>

      <FieldGroup.Section title="More">
        <Switch
          label="Edit selected text by voice"
          value={choices.voiceEdit}
          onValueChange={(voiceEdit) => update({ voiceEdit })}
        />
        <Switch
          label="Vibrate when listening starts and stops"
          value={choices.haptics}
          onValueChange={(haptics) => update({ haptics })}
        />
        <TextInput
          value={instructions}
          placeholder="Your own rules, e.g. “British spelling”"
          multiline
          numberOfLines={2}
          onChangeText={(value) => {
            instructions.value = value;
            instructionsDraft.current = value;
          }}
          onBlur={() => {
            if (instructionsDraft.current !== choices.instructions)
              update({ instructions: instructionsDraft.current });
          }}
        />
        <FieldGroup.SectionFooter>
          <Text>
            Select text and dictate “make this shorter” or “translate to
            Portuguese” to change it. Your own rules apply to every polish.
          </Text>
        </FieldGroup.SectionFooter>
        <SettingsError error={save.error} />
      </FieldGroup.Section>

      <FieldGroup.Section title="Recent dictations">
        <Switch
          label="Keep my last 10 on this phone"
          value={choices.keepRecent}
          onValueChange={(keepRecent) => {
            if (!keepRecent) clearRecentDictations();
            update({ keepRecent });
            void queryClient.invalidateQueries({
              queryKey: ["dictation-recent"],
            });
          }}
        />
        {(recent.data ?? []).map((item) => (
          <ListItem
            key={`${item.at}`}
            supportingText={[
              new Date(item.at).toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
              }),
              item.app,
              item.delivery === "copied" ? "copied" : null,
            ]
              .filter(Boolean)
              .join(" · ")}
            trailing={
              <Button
                label="Copy"
                variant="text"
                onPress={() => copyDictation(item.text)}
              />
            }
          >
            <Text>
              {item.text.length > 140
                ? `${item.text.slice(0, 140)}…`
                : item.text}
            </Text>
          </ListItem>
        ))}
        {(recent.data?.length ?? 0) > 0 && (
          <Button
            label="Clear"
            variant="text"
            onPress={() => {
              clearRecentDictations();
              void queryClient.invalidateQueries({
                queryKey: ["dictation-recent"],
              });
            }}
          />
        )}
        <FieldGroup.SectionFooter>
          <Text>
            Where your words go: your voice goes only to your speech provider,
            and the text only to your polish provider, each with your own key.
            Nothing goes to Mirna. Recent dictations stay on this phone and
            never sync to your Mac.
          </Text>
        </FieldGroup.SectionFooter>
      </FieldGroup.Section>
    </SettingsPage>
  );
}
