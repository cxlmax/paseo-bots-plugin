import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { View } from "react-native";
import type { CredentialControl, CredentialPanel } from "../shared/credentials";
import { type AssistantData, useCredentialCall } from "./data";
import { SelectField } from "./rnr/select";
import { ActionBar, Button, Disclosure, FieldGroup, ModalLoading, ModalState, ModalText, useFieldLayout, wrapRow, type Theme } from "./ui";

const labels = {
  https_health: "vaultHealth", ssh_status: "vaultSsh", database_check: "vaultDatabase",
  active: "vaultActive", paused: "vaultPaused", revoked: "vaultRevoked",
  unsupported: "vaultUnsupported", uninitialized: "vaultNew", offline: "vaultOffline", locked: "vaultLocked",
  pending: "vaultPending", complete: "vaultComplete", cancelled: "vaultCancelled",
  failed: "vaultFailed", denied: "vaultDenied", proxy_error: "knowledgeProxy",
  initialize: "vaultInitialize", add: "vaultAdd", view: "vaultView", rotate: "vaultRotate",
  revoke: "vaultRevoke", lock: "vaultLock", unlock: "vaultUnlock", devices: "vaultDevices",
  sync: "knowledgeSync", recover: "vaultRecover",
} as const;

type Action = CredentialPanel["actions"][number];
type Props = { theme: Theme; id: string; hostId?: string; data: AssistantData };

export function CredentialSettings({ theme, id, hostId, data }: Props) {
  const { t, locale } = data;
  const { narrow, onLayout } = useFieldLayout();
  const [project, selectProject] = useState("");
  const [selected, select] = useState("");
  const call = useCredentialCall();
  const cache = useQueryClient();
  const queryKey = ["credentials", hostId, id];
  const status = useQuery({
    queryKey, queryFn: () => call({ id, hostId, action: "status" }),
    gcTime: 0, retry: false, refetchOnWindowFocus: true,
  });
  const change = useMutation({
    mutationFn: (input: CredentialControl) => call(input),
    retry: false,
    onMutate: () => cache.cancelQueries({ queryKey }),
    onSuccess: panel => cache.setQueryData(queryKey, panel),
  });
  const panel = status.data;
  if (!panel && status.isLoading) return <ModalLoading theme={theme} label={t("loading")} />;
  const busy = change.isPending || status.isFetching;
  const refresh = <Button theme={theme} outline label={t("vaultCheck")} disabled={busy} busy={status.isFetching}
    onPress={() => { change.reset(); void status.refetch(); }} />;
  if (!panel || status.isError || change.isError) return <ModalState theme={theme} icon="CircleAlert" text={t("vaultFailed")} error>
    {refresh}
  </ModalState>;

  const scope = panel.scopes.includes(project) ? project : panel.scopes[0];
  const references = panel.references.filter(link => link.scope === scope);
  const current = references.find(item => item.ref === selected) ?? references[0];
  function button(action: Action) {
    if (!panel?.actions.includes(action)) return null;
    const target = ["rotate", "revoke", "view"].includes(action);
    if (target && (!current || current.state === "revoked")) return null;
    if (action === "add" && !scope) return null;
    return <Button theme={theme} label={t(labels[action])} primary={["unlock", "initialize", "add"].includes(action)}
      danger={action === "revoke"} disabled={busy} busy={change.isPending && change.variables.action === action}
      onPress={() => change.mutate({ id, hostId, action, ...(target && { ref: current.ref }),
        ...((target || action === "add") && { scope }) })} />;
  }
  const outcome = panel.outcome && <View accessibilityLiveRegion="polite">
    <ModalText theme={theme} strong>{t(labels[panel.outcome])}</ModalText>
  </View>;
  if (panel.state !== "ready") return <View style={{ gap: 12 }}>
    <ModalState theme={theme} text={t(labels[panel.state])} icon={panel.state === "locked" ? "Lock" : "ShieldCheck"}
      error={["denied", "offline", "failed", "proxy_error"].includes(panel.state)}>
      {refresh}{button("initialize")}{button("unlock")}{button("recover")}{button("sync")}
    </ModalState>
    {outcome}
  </View>;

  return <View style={{ gap: 16 }} onLayout={onLayout}>
    <FieldGroup theme={theme} narrow={narrow}>
      {scope ? <SelectField theme={theme} label={t("vaultProject")} value={scope} disabled={busy}
        choices={panel.scopes.map(value => ({ value, label: value.slice(8) }))}
        onChange={value => { selectProject(value); select(""); }} /> : <ModalText theme={theme} muted>{t("vaultNoProject")}</ModalText>}
      {current ? <>
        <SelectField theme={theme} label={t("vaultReference")} value={current.ref} disabled={busy}
          choices={references.map(link => ({ value: link.ref, label: t(labels[link.purpose]) + " · " + link.ref.slice(-8) }))}
          onChange={select} />
        <ModalText theme={theme}>{t(labels[current.state])}</ModalText>
        <View style={wrapRow}>{button("view")}{button("rotate")}{button("revoke")}</View>
      </> : scope && <ModalText theme={theme} muted>{t("vaultEmpty")}</ModalText>}
      <ModalText theme={theme} muted>{t("vaultConfirm")}</ModalText>
    </FieldGroup>
    <Disclosure theme={theme} narrow={narrow} icon="Monitor" title={t("vaultAccess")}
      summary={panel.pending === undefined ? undefined : t("knowledgePending", { count: panel.pending })}>
      {panel.devices !== undefined && <ModalText theme={theme}>{t("vaultDeviceCount", { count: panel.devices })}</ModalText>}
      {panel.rotations !== undefined && <ModalText theme={theme}>{t("vaultRotations", { count: panel.rotations })}</ModalText>}
      {panel.lastSync && <ModalText theme={theme}>{t("knowledgeSynced", { time: new Date(panel.lastSync).toLocaleString(locale) })}</ModalText>}
      <View style={wrapRow}>{button("devices")}{button("sync")}{button("recover")}</View>
    </Disclosure>
    {panel.audit.length > 0 && <Disclosure theme={theme} narrow={narrow} icon="History" title={t("vaultActivity")}>
      {panel.audit.map((item, index) => <View key={index} style={{ gap: 4 }}>
        <ModalText theme={theme}>{t(labels[item.action])} · {t(labels[item.state])}</ModalText>
        <ModalText theme={theme} muted>{new Date(item.at).toLocaleString(locale)}</ModalText>
      </View>)}
    </Disclosure>}
    {outcome}
    <ActionBar leading={button("lock")}>{refresh}{button("add")}</ActionBar>
  </View>;
}
