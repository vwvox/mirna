import { Stack, useLocalSearchParams } from "expo-router";

import { WalkScreen } from "@/lesson/walk-screen";

export default function WalkRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return (
    <>
      <Stack.Screen
        options={{
          animation: "fade",
          contentStyle: { backgroundColor: "#1F3329" },
        }}
      />
      <WalkScreen key={id} sessionId={id} />
    </>
  );
}
