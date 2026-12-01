import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "expo-router";
import { FlatList, StyleSheet, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

import { IconButton } from "@/components/ui/icon-button";
import {
  ControlSize,
  CornerCurve,
  Radius,
  Spacing,
  Typography,
} from "@/constants/theme";
import { confirmDestructive } from "@/lib/confirm";
import { showToast } from "@/lib/toast";
import { createStyleHook } from "@/settings/theme-provider";

import {
  clearRecentDictations,
  copyDictation,
  deleteRecentDictation,
  dictationStatus,
  recentDictations,
  type RecentDictation,
} from "../../modules/dictation";
import {
  dictationMeta,
  RECENT_LIMIT,
  RECENT_QUERY_KEY,
} from "./history-model";
import { useDictationChoices } from "./settings";

/** The last dictations on this phone, newest first, each with Copy and Delete. */
export function DictationHistory() {
  const styles = useStyles();
  const router = useRouter();
  const queryClient = useQueryClient();
  const choices = useDictationChoices();
  const available = dictationStatus().available;
  const recent = useQuery({
    queryKey: RECENT_QUERY_KEY,
    queryFn: () => recentDictations(),
    // New dictations arrive from the bubble while this screen is open.
    refetchInterval: 2000,
  });
  const remove = useMutation({
    mutationFn: async (at: number) => deleteRecentDictation(at),
    onSettled: () => queryClient.invalidateQueries({ queryKey: RECENT_QUERY_KEY }),
  });
  const removeAll = useMutation({
    mutationFn: async () => {
      if (await confirmDestructive("Delete all dictations?", "Delete all"))
        clearRecentDictations();
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: RECENT_QUERY_KEY }),
  });
  const items = recent.data ?? [];

  const copy = (item: RecentDictation) => {
    const copied = copyDictation(item.text);
    showToast({
      id: "dictation-copied",
      title: copied ? "Copied" : "Couldn’t copy",
    });
  };

  return (
    <SafeAreaView style={styles.page}>
      <View style={styles.header}>
        <IconButton
          accessibilityLabel="Back"
          icon="back"
          onPress={() => router.back()}
        />
        <Text style={styles.title}>Your dictations</Text>
        {items.length > 0 ? (
          <IconButton
            accessibilityLabel="Delete all dictations"
            icon="delete"
            tone="muted"
            onPress={() => removeAll.mutate()}
          />
        ) : (
          <View style={styles.spacer} />
        )}
      </View>
      <FlatList
        data={items}
        keyExtractor={(item) => String(item.at)}
        contentContainerStyle={styles.list}
        ListEmptyComponent={
          <Text style={styles.empty}>
            {!available
              ? "Dictation in other apps is available on Android."
              : choices.keepRecent
                ? `Nothing yet. Your last ${RECENT_LIMIT} dictations will show here, so you can copy them again.`
                : `Keeping dictations is off. Turn on “Keep my last ${RECENT_LIMIT}” in Settings › Dictation.`}
          </Text>
        }
        ListFooterComponent={
          items.length > 0 ? (
            <Text style={styles.footer}>
              Your last {RECENT_LIMIT} dictations stay on this phone only and
              never sync to your Mac.
            </Text>
          ) : null
        }
        renderItem={({ item }) => (
          <View style={styles.card}>
            <Text style={styles.text} selectable>
              {item.text}
            </Text>
            <View style={styles.row}>
              <Text style={styles.meta} numberOfLines={1}>
                {dictationMeta(item, new Date())}
              </Text>
              <IconButton
                accessibilityLabel="Copy"
                icon="copy"
                onPress={() => copy(item)}
              />
              <IconButton
                accessibilityLabel="Delete"
                icon="delete"
                tone="destructive"
                onPress={() => remove.mutate(item.at)}
              />
            </View>
          </View>
        )}
      />
    </SafeAreaView>
  );
}

const useStyles = createStyleHook((Colors) => ({
  page: { flex: 1, backgroundColor: Colors.background },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: Spacing.md,
    paddingTop: Spacing.sm,
    paddingBottom: Spacing.md,
  },
  title: { ...Typography.section, color: Colors.ink },
  spacer: { width: ControlSize.default, height: ControlSize.default },
  list: { padding: Spacing.md, gap: Spacing.md },
  empty: { ...Typography.body, color: Colors.muted, textAlign: "center" },
  footer: { ...Typography.caption, color: Colors.muted, textAlign: "center" },
  card: {
    paddingTop: Spacing.md,
    paddingHorizontal: Spacing.md,
    paddingBottom: Spacing.xs,
    backgroundColor: Colors.surface,
    borderRadius: Radius.card,
    borderCurve: CornerCurve.squircle,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Colors.border,
  },
  text: { ...Typography.body, color: Colors.ink },
  row: { flexDirection: "row", alignItems: "center", gap: Spacing.xs },
  meta: { ...Typography.caption, color: Colors.muted, flex: 1 },
}));
