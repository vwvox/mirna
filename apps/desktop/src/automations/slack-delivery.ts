const MAX_SLACK_CHANNELS = 200;

export type SlackChannel = {
  id: string;
  name: string;
  isPrivate: boolean;
};

export class SlackDeliveryError extends Error {
  constructor() {
    super("Slack recap delivery is unavailable");
    this.name = "SlackDeliveryError";
  }
}

export async function listSlackChannels({
  apiBaseUrl,
  accessToken,
  signal,
  fetcher = fetch,
}: {
  apiBaseUrl: string;
  accessToken: string;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}): Promise<SlackChannel[]> {
  const response = await fetcher(
    apiUrl(apiBaseUrl, "/messenger/slack/channels"),
    {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
      },
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal,
    },
  );
  if (!response.ok) throw new SlackDeliveryError();
  const value: unknown = await response.json();
  if (!isRecord(value) || !Array.isArray(value.channels)) {
    throw new SlackDeliveryError();
  }
  if (value.channels.length > MAX_SLACK_CHANNELS) {
    throw new SlackDeliveryError();
  }
  return value.channels.map((channel) => {
    if (
      !isRecord(channel) ||
      typeof channel.id !== "string" ||
      typeof channel.name !== "string" ||
      typeof channel.is_private !== "boolean"
    ) {
      throw new SlackDeliveryError();
    }
    return {
      id: channel.id,
      name: channel.name,
      isPrivate: channel.is_private,
    };
  });
}

export async function sendSlackRecap({
  apiBaseUrl,
  accessToken,
  channel,
  text,
  signal,
  fetcher = fetch,
}: {
  apiBaseUrl: string;
  accessToken: string;
  channel: string;
  text: string;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
}) {
  const response = await fetcher(
    apiUrl(apiBaseUrl, "/messenger/slack/messages"),
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ channel, text }),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
      signal,
    },
  );
  if (!response.ok) throw new SlackDeliveryError();
}

export function buildSlackRecap({
  senderName,
  noteTitle,
  noteBody,
}: {
  senderName: string;
  noteTitle: string;
  noteBody: string;
}) {
  const signature = `\n\n_Sent by ${senderName} via Anarlog_`;
  const prefix = `*${noteTitle}*\n\n`;
  const bodyBudget = 40_000 - prefix.length - signature.length;
  const body =
    noteBody.length <= bodyBudget
      ? noteBody
      : `${noteBody.slice(0, Math.max(0, bodyBudget - 1)).trimEnd()}…`;
  return `${prefix}${body}${signature}`;
}

function apiUrl(apiBaseUrl: string, path: string) {
  try {
    const base = new URL(apiBaseUrl);
    if (
      !["http:", "https:"].includes(base.protocol) ||
      base.username ||
      base.password ||
      base.search ||
      base.hash
    ) {
      throw new SlackDeliveryError();
    }
    return new URL(path, base.origin);
  } catch (error) {
    if (error instanceof SlackDeliveryError) throw error;
    throw new SlackDeliveryError();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function getSlackRecapSenderName(user: {
  email?: string;
  user_metadata?: Record<string, unknown>;
}) {
  const metadata = user.user_metadata;
  return typeof metadata?.full_name === "string" && metadata.full_name.trim()
    ? metadata.full_name.trim()
    : typeof metadata?.name === "string" && metadata.name.trim()
      ? metadata.name.trim()
      : user.email || "A Mirna user";
}
