import { createContext, useContext } from "react";

import type { ChatSessionRenderProps } from "./session-provider";

/**
 * The open chat, for pages that show it in the main area (Ask about your
 * notes) rather than in the floating or side panel.
 */
export const ChatSessionPropsContext =
  createContext<ChatSessionRenderProps | null>(null);

export function useChatSessionProps() {
  return useContext(ChatSessionPropsContext);
}
