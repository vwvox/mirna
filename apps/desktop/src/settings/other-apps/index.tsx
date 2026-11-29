import { Trans, useLingui } from "@lingui/react/macro";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Copy, Lock, Warning } from "@anlg/ui/components/icons";
import { cn } from "@anlg/utils";

import { useLiveQuery } from "~/db";
import {
  commands,
  type OtherAppClient,
  type OtherAppsOverview,
  type OtherAppsSettings,
} from "~/types/tauri.gen";

const OVERVIEW_KEY = ["other-apps", "overview"] as const;

function useOverview() {
  return useQuery({
    queryKey: OVERVIEW_KEY,
    queryFn: async (): Promise<OtherAppsOverview> => {
      const result = await commands.otherAppsOverview();
      if (result.status === "error") throw new Error(result.error);
      return result.data;
    },
    // New requests from other apps show up while the page is open.
    refetchInterval: 5_000,
  });
}

const FOLDERS_SQL = `
  SELECT DISTINCT CASE WHEN instr(folder_path, '/') > 0
                       THEN substr(folder_path, 1, instr(folder_path, '/') - 1)
                       ELSE folder_path END AS folder
  FROM sessions WHERE deleted_at IS NULL AND folder_path != ''
  ORDER BY folder
`;

type When = { kind: "today" | "yesterday" | "date"; text: string };

function whenOf(iso: string, locale: string): When | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const clock = date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === new Date().toDateString()) return { kind: "today", text: clock };
  if (date.toDateString() === new Date(Date.now() - 86_400_000).toDateString()) {
    return { kind: "yesterday", text: clock };
  }
  return { kind: "date", text: date.toLocaleDateString(locale, { day: "numeric", month: "short" }) };
}

export function SettingsOtherApps() {
  const { t, i18n } = useLingui();
  const timeOf = (iso: string) => {
    const when = whenOf(iso, i18n.locale);
    if (!when) return "";
    if (when.kind === "today") return t`today at ${when.text}`;
    if (when.kind === "yesterday") return t`yesterday at ${when.text}`;
    return when.text;
  };
  const client = useQueryClient();
  const { data } = useOverview();
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const { data: folders = [] } = useLiveQuery<{ folder: string }, string[]>({
    sql: FOLDERS_SQL,
    mapRows: (rows) => rows.map((row) => row.folder).filter(Boolean),
  });

  const settings: OtherAppsSettings = data?.settings ?? {
    enabled: false,
    folders: null,
    summaries: true,
    transcripts: true,
    people: false,
  };

  const save = async (next: OtherAppsSettings) => {
    setError(null);
    client.setQueryData(OVERVIEW_KEY, (old: OtherAppsOverview | undefined) =>
      old ? { ...old, settings: next } : old,
    );
    const result = await commands.otherAppsSetSettings(next);
    if (result.status === "error") setError(result.error);
    await client.invalidateQueries({ queryKey: OVERVIEW_KEY });
  };

  const connect = async (app: OtherAppClient, on: boolean) => {
    setError(null);
    const result = on
      ? await commands.otherAppsConnect(app)
      : await commands.otherAppsDisconnect(app);
    if (result.status === "error") setError(result.error);
    await client.invalidateQueries({ queryKey: OVERVIEW_KEY });
  };

  const names: Record<OtherAppClient, string> = {
    claude_desktop: "Claude Desktop",
    claude_code: "Claude Code",
  };
  const scoped = settings.folders != null;
  const chosen = new Set(settings.folders ?? []);

  return (
    <div className="flex max-w-[900px] flex-col gap-5 px-10 pt-7 pb-10">
      <div>
        <div className="text-muted-foreground text-[13px]">
          <Trans>Settings · Privacy</Trans>
        </div>
        <h1 className="font-brand mt-0.5 text-[32px] font-medium tracking-[-0.01em]">
          <Trans>Other apps</Trans>
        </h1>
      </div>
      <p className="max-w-[640px] text-[15px] leading-[1.55]">
        <Trans>
          Let AI apps on this Mac, like Claude Desktop or Claude Code, search
          your conversations and read what they need, so you can ask them things
          like “draft my week's update from my meetings”.
        </Trans>
      </p>

      <div className="bg-card border-border rounded-[14px] border px-[18px] py-4">
        <label className="flex items-center gap-3.5">
          <span className="min-w-0 flex-1">
            <b className="block text-base">
              <Trans>Let apps on this Mac ask Mirna</Trans>
            </b>
            <small className="text-muted-foreground mt-0.5 block text-[13px] leading-[1.45]">
              <Trans>
                Off until you turn it on. Apps can search and read. If they
                suggest an edit, it waits for you to accept it.
              </Trans>
            </small>
          </span>
          <input
            type="checkbox"
            role="switch"
            aria-label={t`Let apps on this Mac ask Mirna`}
            checked={settings.enabled}
            onChange={(event) => void save({ ...settings, enabled: event.target.checked })}
            className={cn([
              "relative h-7 w-[46px] shrink-0 cursor-pointer appearance-none rounded-pill transition-colors",
              "after:absolute after:top-[3px] after:left-[3px] after:size-[22px] after:rounded-pill after:bg-white after:shadow after:transition-all",
              "bg-[#C9D2C4] checked:bg-mirna-serra checked:after:left-[21px]",
            ])}
          />
        </label>
      </div>

      <div
        role="note"
        className="border-mirna-terra/30 bg-mirna-terra/10 flex items-start gap-3 rounded-[14px] border px-4 py-3.5 text-sm leading-[1.5]"
      >
        <Warning size={20} className="text-mirna-terra mt-px shrink-0" />
        <span>
          <b>
            <Trans>What these apps read leaves your Mac.</Trans>
          </b>{" "}
          <Trans>
            Claude Desktop and Claude Code send it to Anthropic to answer you,
            and other apps send it to their own AI company. Mirna's promise that
            nothing leaves your Mac covers Mirna, not them.
          </Trans>
        </span>
      </div>

      {error ? (
        <p className="text-mirna-terra text-sm" role="alert">
          {error}
        </p>
      ) : null}

      <section className="bg-card border-border flex flex-col gap-3 rounded-[14px] border px-[18px] py-4">
        <h2 className="text-muted-foreground text-xs font-semibold tracking-[0.06em] uppercase">
          <Trans>Apps</Trans>
        </h2>
        {(data?.clients ?? []).map((status) => (
          <div
            key={status.client}
            className="border-border grid grid-cols-[36px_minmax(0,1fr)_auto] items-center gap-3 border-b py-2.5 last:border-b-0"
          >
            <span className="bg-muted text-mirna-serra flex size-9 items-center justify-center rounded-[10px] text-[13px] font-bold">
              {status.client === "claude_desktop" ? "CD" : "CC"}
            </span>
            <span>
              <b className="block text-sm">
                {names[status.client]}
                {status.connected ? (
                  <span className="bg-mirna-moss/60 text-mirna-serra ml-1.5 inline-block rounded-pill px-2 text-[11px] font-semibold">
                    <Trans>Connected</Trans>
                  </span>
                ) : null}
              </b>
              <span className="text-muted-foreground text-xs">
                {!status.installed ? (
                  <Trans>Not on this Mac</Trans>
                ) : status.lastAsked ? (
                  <Trans>Last asked {timeOf(status.lastAsked)}</Trans>
                ) : status.connected ? (
                  <Trans>Hasn't asked anything yet</Trans>
                ) : (
                  <Trans>Not connected</Trans>
                )}
              </span>
            </span>
            {status.installed ? (
              <button
                type="button"
                disabled={!settings.enabled && !status.connected}
                onClick={() => void connect(status.client, !status.connected)}
                className={cn([
                  "h-9 rounded-[9px] border px-3 text-[13px] font-semibold disabled:opacity-50",
                  status.connected
                    ? "border-mirna-terra/30 text-mirna-terra bg-card"
                    : "bg-mirna-serra text-mirna-mist border-mirna-serra",
                ])}
              >
                {status.connected ? <Trans>Disconnect</Trans> : <Trans>Connect</Trans>}
              </button>
            ) : (
              <span />
            )}
          </div>
        ))}
        <div className="flex flex-wrap items-center gap-2.5 pt-1">
          <button
            type="button"
            disabled={!data}
            onClick={() => {
              void navigator.clipboard.writeText(data?.command ?? "");
              setCopied(true);
              setTimeout(() => setCopied(false), 2000);
            }}
            className="bg-mirna-serra text-mirna-mist inline-flex h-9 items-center gap-1.5 rounded-[9px] px-3 text-[13px] font-semibold"
          >
            <Copy size={14} />
            {copied ? <Trans>Copied</Trans> : <Trans>Add another app</Trans>}
          </button>
          <code className="bg-muted border-border rounded-lg border px-2.5 py-1.5 font-mono text-xs">
            {data?.command ?? "mirna mcp"}
          </code>
          <span className="text-muted-foreground text-xs">
            <Trans>Copies the command for any app that speaks MCP</Trans>
          </span>
        </div>
      </section>

      <section className="bg-card border-border flex flex-col gap-3 rounded-[14px] border px-[18px] py-4">
        <h2 className="text-muted-foreground text-xs font-semibold tracking-[0.06em] uppercase">
          <Trans>What they can see</Trans>
        </h2>
        <label className="flex items-start gap-2.5 text-sm">
          <input
            type="radio"
            name="other-apps-scope"
            checked={!scoped}
            onChange={() => void save({ ...settings, folders: null })}
            className="accent-mirna-serra mt-0.5 size-[18px]"
          />
          <Trans>All notes and lessons</Trans>
        </label>
        <label className="flex items-start gap-2.5 text-sm">
          <input
            type="radio"
            name="other-apps-scope"
            checked={scoped}
            onChange={() => void save({ ...settings, folders: folders.slice(0, 1) })}
            className="accent-mirna-serra mt-0.5 size-[18px]"
          />
          <Trans>Only these folders and courses</Trans>
        </label>
        {scoped ? (
          <div className="ml-7 flex flex-wrap gap-1.5">
            {folders.map((folder) => {
              const on = chosen.has(folder);
              return (
                <button
                  key={folder}
                  type="button"
                  aria-pressed={on}
                  onClick={() => {
                    const next = new Set(chosen);
                    if (on) next.delete(folder);
                    else next.add(folder);
                    void save({ ...settings, folders: [...next] });
                  }}
                  className={cn([
                    "inline-flex h-8 items-center rounded-pill border px-3 text-[13px] font-semibold",
                    on ? "bg-mirna-moss border-[#B9C9BC] text-mirna-serra" : "border-border bg-card",
                  ])}
                >
                  {on ? "✓ " : ""}
                  {folder}
                </button>
              );
            })}
          </div>
        ) : null}
        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(240px,100%),1fr))] gap-x-6 gap-y-2.5">
          <label className="flex items-start gap-2.5 text-sm">
            <input
              type="checkbox"
              checked={settings.summaries}
              onChange={(event) => void save({ ...settings, summaries: event.target.checked })}
              className="accent-mirna-serra mt-0.5 size-[18px]"
            />
            <Trans>Summaries and typed notes</Trans>
          </label>
          <label className="flex items-start gap-2.5 text-sm">
            <input
              type="checkbox"
              checked={settings.transcripts}
              onChange={(event) => void save({ ...settings, transcripts: event.target.checked })}
              className="accent-mirna-serra mt-0.5 size-[18px]"
            />
            <span>
              <Trans>Transcripts</Trans>
              <small className="text-muted-foreground block text-xs">
                <Trans>Only the passages a search finds, unless the app asks for one whole</Trans>
              </small>
            </span>
          </label>
          <label className="flex items-start gap-2.5 text-sm">
            <input
              type="checkbox"
              checked={settings.people}
              onChange={(event) => void save({ ...settings, people: event.target.checked })}
              className="accent-mirna-serra mt-0.5 size-[18px]"
            />
            <span>
              <Trans>People's details</Trans>
              <small className="text-muted-foreground block text-xs">
                <Trans>Emails, job titles and companies; names are always shared</Trans>
              </small>
            </span>
          </label>
          <div className="flex items-start gap-2.5 text-sm">
            <Lock size={18} className="text-muted-foreground mt-px shrink-0" />
            <span>
              <Trans>Never: locked notes and audio</Trans>
              <small className="text-muted-foreground block text-xs">
                <Trans>Whatever you pick above</Trans>
              </small>
            </span>
          </div>
        </div>
      </section>

      <section className="bg-card border-border flex flex-col gap-1 rounded-[14px] border px-[18px] py-4">
        <h2 className="text-muted-foreground mb-2 text-xs font-semibold tracking-[0.06em] uppercase">
          <Trans>What they asked</Trans>
        </h2>
        {(data?.activity ?? []).length > 0 ? (
          <ul className="flex flex-col">
            {data!.activity.map((entry, index) => (
              <li
                key={`${entry.at}-${index}`}
                className="border-border grid grid-cols-[96px_minmax(0,1fr)_auto] items-center gap-3 border-b py-2 text-[13px] leading-[1.45] last:border-b-0"
              >
                <span className="text-muted-foreground font-mono text-xs">{timeOf(entry.at)}</span>
                <span>
                  <b className="font-semibold">{entry.app}</b> {entry.detail}
                </span>
                {entry.action === "suggest" ? (
                  <span className="bg-mirna-ipe/20 rounded-pill px-2 text-[11px] font-semibold">
                    <Trans>Waiting for you</Trans>
                  </span>
                ) : (
                  <span />
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-muted-foreground text-[13px]">
            <Trans>Nothing yet. Every search and read shows here.</Trans>
          </p>
        )}
      </section>
    </div>
  );
}
