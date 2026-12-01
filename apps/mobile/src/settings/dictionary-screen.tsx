import { Row, Spacer, useNativeState } from "@expo/ui";
import { useForm } from "@tanstack/react-form";

import { SettingsError, SettingsPage } from "@/settings/components";
import { FieldGroup } from "@/settings/field-group";
import { Button, Text, TextInput } from "@/settings/fields";
import { usePreferenceMutation, usePreferences } from "@/settings/preferences";
import {
  canAddReplacement,
  MAX_DICTIONARY_TERMS,
  normalizeDictionary,
  normalizeReplacements,
} from "@/settings/preferences-model";

export function DictionarySettings() {
  return (
    <SettingsPage title="Dictionary">
      <Terms />
      <Replacements />
    </SettingsPage>
  );
}

function Terms() {
  const preferences = usePreferences();
  const save = usePreferenceMutation("personalization_dictionary_terms");
  const input = useNativeState("");
  const terms = preferences.personalization_dictionary_terms;
  const canAdd = (term: string) =>
    term.trim().length >= 2 &&
    term.trim().length <= 100 &&
    terms.length < MAX_DICTIONARY_TERMS;
  const form = useForm({
    defaultValues: { term: "" },
    onSubmit: async ({ value }) => {
      if (!canAdd(value.term)) return;
      await save.mutateAsync(normalizeDictionary([...terms, value.term]));
      input.value = "";
      form.reset();
    },
  });
  return (
    <>
      <FieldGroup.Section>
        <TextInput
          value={input}
          placeholder="Add a name, acronym, or term"
          autoCorrect={false}
          onChangeText={(value) => {
            input.value = value;
            form.setFieldValue("term", value);
          }}
          onSubmitEditing={() => {
            void form.handleSubmit().catch(() => {});
          }}
        />
        <form.Subscribe selector={(state) => state.values.term}>
          {(term) => (
            <Button
              label="Add term"
              disabled={save.isPending || !canAdd(term)}
              onPress={() => {
                void form.handleSubmit().catch(() => {});
              }}
            />
          )}
        </form.Subscribe>
        <FieldGroup.SectionFooter>
          <Text>
            Help dictation and transcription spell names, company jargon, and
            product terms right. Up to 100 terms, 100 characters each. Your Mac
            keeps the same Dictionary: changes on either one reach the other
            when the phone syncs.
          </Text>
        </FieldGroup.SectionFooter>
        <SettingsError error={save.error} />
      </FieldGroup.Section>
      <FieldGroup.Section
        title={`${terms.length} ${terms.length === 1 ? "term" : "terms"}`}
      >
        {terms.length === 0 ? (
          <Text>Your dictionary is empty.</Text>
        ) : (
          terms.map((term) => (
            <Row key={term} alignment="center">
              <Text>{term}</Text>
              <Spacer flexible />
              <Button
                label="Remove"
                variant="text"
                disabled={save.isPending}
                onPress={() =>
                  save.mutate(terms.filter((value) => value !== term))
                }
              />
            </Row>
          ))
        )}
      </FieldGroup.Section>
    </>
  );
}

function Replacements() {
  const preferences = usePreferences();
  const save = usePreferenceMutation("personalization_dictionary_replacements");
  const said = useNativeState("");
  const typed = useNativeState("");
  const replacements = preferences.personalization_dictionary_replacements;
  const form = useForm({
    defaultValues: { from: "", to: "" },
    onSubmit: async ({ value }) => {
      if (!canAddReplacement(replacements, value.from, value.to)) return;
      await save.mutateAsync(normalizeReplacements([...replacements, value]));
      said.value = "";
      typed.value = "";
      form.reset();
    },
  });
  const submit = () => {
    void form.handleSubmit().catch(() => {});
  };
  return (
    <>
      <FieldGroup.Section title="Replacements">
        <TextInput
          value={said}
          placeholder="When I say"
          autoCorrect={false}
          onChangeText={(value) => {
            said.value = value;
            form.setFieldValue("from", value);
          }}
        />
        <TextInput
          value={typed}
          placeholder="Type"
          autoCorrect={false}
          onChangeText={(value) => {
            typed.value = value;
            form.setFieldValue("to", value);
          }}
          onSubmitEditing={submit}
        />
        <form.Subscribe selector={(state) => state.values}>
          {(values) => (
            <Button
              label="Add replacement"
              disabled={
                save.isPending ||
                !canAddReplacement(replacements, values.from, values.to)
              }
              onPress={submit}
            />
          )}
        </form.Subscribe>
        <FieldGroup.SectionFooter>
          <Text>
            Dictation types the text you want for a phrase you say, like your
            address for "my email", or the right spelling for a name it keeps
            getting wrong. Not used when editing a selection.
          </Text>
        </FieldGroup.SectionFooter>
        <SettingsError error={save.error} />
      </FieldGroup.Section>
      {replacements.length > 0 ? (
        <FieldGroup.Section
          title={`${replacements.length} ${replacements.length === 1 ? "replacement" : "replacements"}`}
        >
          {replacements.map((replacement) => (
            <Row key={replacement.from} alignment="center">
              <Text>{`${replacement.from} → ${replacement.to}`}</Text>
              <Spacer flexible />
              <Button
                label="Remove"
                variant="text"
                disabled={save.isPending}
                onPress={() =>
                  save.mutate(
                    replacements.filter(
                      (entry) => entry.from !== replacement.from,
                    ),
                  )
                }
              />
            </Row>
          ))}
        </FieldGroup.Section>
      ) : null}
    </>
  );
}
