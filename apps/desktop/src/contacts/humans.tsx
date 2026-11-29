import { PersonPage } from "~/people/page";
import { type Tab } from "~/store/zustand/tabs";

export function TabContentHuman({
  tab,
}: {
  tab: Extract<Tab, { type: "humans" }>;
}) {
  return <PersonPage humanId={tab.id} />;
}
