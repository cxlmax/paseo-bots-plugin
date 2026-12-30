import { SettingsCard, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { View } from "react-native";
import { sharedScope } from "../shared/bots";
import type { KnowledgeConfig, KnowledgeStatus } from "../shared/knowledge";
import { assistantErrorKey, useKnowledgeCall, type AssistantData } from "./data";
import { SelectField } from "./rnr/select";
import { ActionBar, Button, Disclosure, Field, ModalLoading, ModalText, Muted, Status, wrapRow, type Theme } from "./ui";

type Props = { theme: Theme; data: AssistantData; hostId?: string };
const routes = {
  legacy: "knowledgeLegacy", local: "knowledgeLocal", server: "knowledgeServer",
  fallback: "knowledgeFallback", offline: "knowledgeOffline",
} as const;
const pathLabels = { vault: "knowledgeVault", python: "knowledgePython", script: "knowledgeScript" } as const;

export function useKnowledgeStatus(hostId?: string, id?: string, enabled = true) {
  const call = useKnowledgeCall();
  return useQuery({
    queryKey: ["knowledge", hostId, id],
    queryFn: () => call({ op: "status", hostId, id }),
    enabled, retry: false,
    refetchInterval: query => query.state.data?.config.enabled ? 15_000 : false,
  });
}

function KnowledgeState({ theme, data, status }: Props & { status: KnowledgeStatus }) {
  const { t, locale } = data;
  const last = status.lastSync && new Date(status.lastSync);
  const error = status.error && assistantErrorKey(status.error);
  return <View style={{ gap: 4 }} accessibilityLiveRegion="polite">
    <ModalText theme={theme} strong>{t(routes[status.route])}</ModalText>
    {status.config.enabled && !!status.config.server && <Muted theme={theme}>
      {t("knowledgePending", { count: status.pending })} · {last && Number.isFinite(last.valueOf())
        ? t("knowledgeSynced", { time: last.toLocaleString(locale) }) : t("knowledgeUnpublished")}
    </Muted>}
    {error && <Status theme={theme} text={t(error === "failed" ? "knowledgeSyncFailed" : error)} />}
  </View>;
}

function validServer(raw: string) {
  if (!raw.trim()) return true;
  try {
    const url = new URL(raw);
    const local = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    return (url.protocol === "https:" || local) && !!url.hostname &&
      !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

export function KnowledgeSettings({ theme, data, hostId }: Props) {
  const { t } = data;
  const call = useKnowledgeCall();
  const cache = useQueryClient();
  const query = useKnowledgeStatus(hostId);
  const [draft, setDraft] = useState<KnowledgeConfig>();
  const action = useMutation({
    mutationFn: (op: "save" | "sync" | "check") => call({ op, hostId, config: op === "sync" ? undefined : draft }),
    onSuccess: async (status, op) => {
      if (op === "check") {
        if (!draft) await query.refetch();
        return;
      }
      if (op === "save") {
        setDraft(undefined);
        void cache.invalidateQueries({ queryKey: ["assistants"] });
      }
      await cache.cancelQueries({ queryKey: ["knowledge", hostId] });
      cache.setQueryData(["knowledge", hostId, undefined], status);
      void cache.invalidateQueries({ queryKey: ["knowledge", hostId] });
    },
  });
  if (query.isPending) return <ModalLoading theme={theme} label={t("loading")} />;
  if (!query.data) return <View style={wrapRow}>
    <Status theme={theme} text={t("knowledgeFailed")} />
    <Button theme={theme} label={t("retry")} busy={query.isFetching} onPress={() => void query.refetch()} />
  </View>;
  const config = draft ?? query.data.config;
  const pending = action.isPending;
  const invalid = config.enabled && !validServer(config.server);
  const check = action.variables === "check" && action.data;
  const failure = action.isError && assistantErrorKey(action.error.message);
  function edit(changes: Partial<KnowledgeConfig>) {
    action.reset();
    setDraft({ ...config, ...changes });
  }
  return <View style={{ gap: 12 }}>
    <SettingsCard>
      <SettingsSwitch label={t("knowledgeEnabled")} value={config.enabled} disabled={pending}
        onValueChange={enabled => edit({ enabled })} />
    </SettingsCard>
    {config.enabled && <>
      {!draft && <KnowledgeState {...{ theme, data }} status={query.data} />}
      <Disclosure theme={theme} icon="Folder" title={t("knowledgePaths")}>
        {(["vault", "python", "script"] as const).map(key =>
          <Field key={key} theme={theme} label={t(pathLabels[key])}
            value={config[key]} editable={!pending} code placeholder={t("knowledgePathHint")} maxLength={2048}
            onChangeText={value => edit({ [key]: value })} />)}
      </Disclosure>
      <Field theme={theme} label={t("knowledgeEndpoint")} value={config.server} placeholder={t("knowledgeOptional")}
        editable={!pending} keyboardType="url" code maxLength={2048} error={invalid ? t("knowledgeBadUrl") : undefined}
        onChangeText={server => edit({ server })} />
    </>}
    {failure && <Status theme={theme} text={t(failure === "failed"
      ? action.variables === "save" ? "knowledgeSaveFailed" : "knowledgeSyncFailed" : failure)} />}
    {query.isError && <Status theme={theme} text={t("knowledgeFailed")} />}
    {action.isSuccess && action.variables === "save" && <Muted theme={theme}>{t("knowledgeSaved")}</Muted>}
    {check && check.ready && !check.error && (draft || !query.data.error) && <Muted theme={theme}>{t("knowledgeSuccess")}</Muted>}
    {check && check.error && (draft || check.error !== query.data.error) &&
      <Status theme={theme} text={t(assistantErrorKey(check.error))} />}
    {(config.enabled || draft) && <ActionBar>
      {config.enabled && <Button theme={theme} quiet label={t("knowledgeCheck")} disabled={pending || invalid}
        busy={pending && action.variables === "check"} onPress={() => action.mutate("check")} />}
      {draft ? <>
        <Button theme={theme} quiet label={t("cancel")} disabled={pending} onPress={() => { setDraft(undefined); action.reset(); }} />
        <Button theme={theme} primary label={t("save")} busy={pending && action.variables === "save"}
          disabled={pending || invalid} onPress={() => action.mutate("save")} />
      </> : !!config.server && <Button theme={theme} outline label={t("knowledgeSync")} disabled={pending}
        busy={pending && action.variables === "sync"} onPress={() => action.mutate("sync")} />}
    </ActionBar>}
  </View>;
}

export function MemoryAccess({ theme, data, id, hostId, projectId, query, scope, onSelect }: Props & {
  id: string; projectId?: string; query: ReturnType<typeof useKnowledgeStatus>; scope: string; onSelect(scope: string): void;
}) {
  const { t } = data;
  const call = useKnowledgeCall();
  const cache = useQueryClient();
  const [draft, setDraft] = useState<string>();
  const grants = useMutation({
    mutationFn: (scopes: string[]) => call({ op: "grants", hostId, id, scopes }),
    onSuccess: async status => {
      onSelect("");
      setDraft(undefined);
      await cache.cancelQueries({ queryKey: ["knowledge", hostId, id] });
      cache.setQueryData(["knowledge", hostId, id], status);
      void cache.invalidateQueries({ queryKey: ["assistants", id, "details", hostId] });
    },
  });
  if (query.isError) return <View style={wrapRow}>
    <Status theme={theme} text={t("knowledgeFailed")} />
    <Button theme={theme} label={t("retry")} busy={query.isFetching} onPress={() => void query.refetch()} />
  </View>;
  const status = query.data;
  if (!status?.config.enabled) return null;
  const scopes = status.scopes ?? [];
  const value = draft ?? scopes.join(", ");
  const choices = [...new Set(value.split(/[,，\n]/).map(item => item.trim()).filter(Boolean))];
  const invalid = choices.length > 32 || choices.some(item => !sharedScope.safeParse(item).success);
  const projectMismatch = !id.startsWith("team:") && choices.some(item => item.startsWith("project:") && item !== "project:" + projectId);
  return <>
    <Disclosure theme={theme} icon="ShieldCheck" title={t("knowledgeGrants")} summary={t(routes[status.route])} compactSummary>
      {!!(status.config.server || status.error) && <KnowledgeState {...{ theme, data, status }} />}
      <Field theme={theme} label={t("knowledgeGrantNames")} value={value} editable={!grants.isPending}
        code placeholder={projectId ? "project:" + projectId : t("knowledgeGrantHint")}
        error={invalid ? t("knowledgeGrantError") : projectMismatch ? t("knowledgeGrantProject") : undefined}
        onChangeText={value => { grants.reset(); setDraft(value); }} />
      <Muted theme={theme}>{t("knowledgeGrantDetails")}</Muted>
      {grants.isError && <Status theme={theme} text={t("knowledgeGrantFailed")} />}
      {grants.isSuccess && <Muted theme={theme}>{t("knowledgeSaved")}</Muted>}
      {draft !== undefined && <ActionBar>
        <Button theme={theme} quiet label={t("cancel")} disabled={grants.isPending} onPress={() => { grants.reset(); setDraft(undefined); }} />
        <Button theme={theme} primary label={t("knowledgeGrantSave")} disabled={invalid || projectMismatch || grants.isPending}
          busy={grants.isPending} onPress={() => grants.mutate(choices)} />
      </ActionBar>}
    </Disclosure>
    {!!scopes.length && <SelectField theme={theme} label={t("knowledgeMemoryArea")} value={scope}
      disabled={grants.isPending} onChange={onSelect}
      choices={[{ value: "", label: t(id.startsWith("team:") ? "knowledgeTeamPrivate" : "knowledgeBotPrivate") },
        ...scopes.map(value => ({ value, label: value }))]} />}
  </>;
}
