import { Icon, Row, Spacer, useNativeState } from "@expo/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { FieldGroup } from "@/settings/field-group";
import { Button, Picker, Text, TextInput } from "@/settings/fields";
import { ProviderModelPicker } from "@/settings/provider-model-picker";
import {
  readProviderKey,
  readProviderSetup,
  saveProviderSetup,
} from "@/settings/providers";
import {
  defaultProviderConfig,
  providersFor,
  type ProviderConfig,
} from "@/settings/providers-model";
import { useColors } from "@/settings/theme-provider";

import {
  DICTATION_POLISH_PROVIDERS,
  DICTATION_SPEECH_PROVIDERS,
  defaultDictationModel,
  type DictationChoice,
} from "./model";

/**
 * Picks the provider, model and key for one dictation step. Keys are shared with the rest of
 * Mirna's provider settings (one key per provider), but choosing one here changes only
 * dictation: phone recordings still go to the Mac.
 */
export function DictationProviderFields({
  step,
  account,
  choice,
  onChoose,
}: {
  step: "speech" | "polish";
  account: string | null;
  choice: DictationChoice | null;
  onChoose: (choice: DictationChoice | null) => void;
}) {
  const kind = step === "speech" ? "stt" : "llm";
  const ids: readonly string[] =
    step === "speech" ? DICTATION_SPEECH_PROVIDERS : DICTATION_POLISH_PROVIDERS;
  const names = new Map(
    providersFor(kind).map((entry) => [entry.id as string, entry.name]),
  );
  return (
    <>
      <Row alignment="center" spacing={8}>
        <Text>Provider</Text>
        <Spacer flexible />
        <Picker
          selectedValue={choice?.provider ?? ""}
          onValueChange={(provider) =>
            onChoose(
              provider
                ? { provider, model: defaultDictationModel(step, provider) }
                : null,
            )
          }
          testID={`dictation-${step}-provider`}
        >
          <Picker.Item value="" label="Choose…" />
          {ids.map((id) => (
            <Picker.Item key={id} value={id} label={names.get(id) ?? id} />
          ))}
        </Picker>
      </Row>
      {choice && (
        <ProviderKeyFields
          key={`${step}:${choice.provider}`}
          kind={kind}
          account={account}
          choice={choice}
          onChoose={onChoose}
        />
      )}
    </>
  );
}

function ProviderKeyFields({
  kind,
  account,
  choice,
  onChoose,
}: {
  kind: "stt" | "llm";
  account: string | null;
  choice: DictationChoice;
  onChoose: (choice: DictationChoice | null) => void;
}) {
  const Colors = useColors();
  const queryClient = useQueryClient();
  const queryKey = ["dictation-provider", account, kind, choice.provider];
  const setup = useQuery({
    queryKey,
    queryFn: async () => {
      const [config, key] = await Promise.all([
        readProviderSetup(account, kind, choice.provider),
        readProviderKey(account, kind, choice.provider),
      ]);
      return { config, hasKey: Boolean(key) };
    },
  });
  const key = useNativeState("");
  const keyDraft = useRef("");
  const baseUrl = useNativeState("");
  const baseUrlDraft = useRef<string | null>(null);
  const model = useRef(choice.model);
  const [replacing, setReplacing] = useState(false);
  const needsBaseUrl = !defaultProviderConfig(kind, choice.provider).baseUrl;
  const save = useMutation({
    mutationFn: async () => {
      const saved = setup.data?.config;
      const config: ProviderConfig = {
        provider: choice.provider,
        baseUrl: baseUrlDraft.current ?? saved?.baseUrl ?? "",
        model:
          model.current ||
          saved?.model ||
          defaultProviderConfig(kind, choice.provider).model ||
          "default",
      };
      // Verifies the key with the provider before keeping it.
      await saveProviderSetup(account, kind, config, keyDraft.current);
      key.value = "";
      keyDraft.current = "";
      setReplacing(false);
      await queryClient.invalidateQueries({ queryKey });
      onChoose({ ...choice, model: model.current });
    },
  });
  if (setup.isPending) return <Text>Loading…</Text>;
  const hasKey = setup.data?.hasKey ?? false;
  const config =
    setup.data?.config ?? defaultProviderConfig(kind, choice.provider);
  return (
    <>
      <ProviderModelPicker
        kind={kind}
        account={account}
        config={config}
        model={choice.model}
        hasKey={hasKey}
        onChange={(value) => {
          model.current = value;
        }}
        onSave={(value) => {
          model.current = value;
          onChoose({ ...choice, model: value });
        }}
      />
      {needsBaseUrl && (!hasKey || replacing) && (
        <TextInput
          value={baseUrl}
          placeholder={config.baseUrl || "HTTPS base URL"}
          autoCapitalize="none"
          autoCorrect={false}
          onChangeText={(value) => {
            baseUrl.value = value;
            baseUrlDraft.current = value;
          }}
        />
      )}
      {hasKey && !replacing ? (
        <Row alignment="center" spacing={8}>
          <Icon
            name={Icon.select({
              ios: "key",
              android: import("@expo/material-symbols/key.xml"),
            })}
            size={18}
            color={Colors.muted}
            style={{ width: 20 }}
          />
          <Text>API key saved</Text>
          <Button
            label="Replace"
            variant="text"
            onPress={() => setReplacing(true)}
          />
        </Row>
      ) : (
        <>
          <TextInput
            value={key}
            placeholder="Paste your API key"
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            editable={!save.isPending}
            onChangeText={(value) => {
              key.value = value;
              keyDraft.current = value;
            }}
            onSubmitEditing={() => save.mutate()}
          />
          <Button
            label={save.isPending ? "Checking the key…" : "Save key"}
            disabled={save.isPending}
            onPress={() => save.mutate()}
          />
        </>
      )}
      {save.error && (
        <FieldGroup.SectionFooter>
          <Text textStyle={{ color: Colors.destructive }}>
            {save.error instanceof Error
              ? save.error.message
              : "Couldn’t save the key."}
          </Text>
        </FieldGroup.SectionFooter>
      )}
    </>
  );
}
