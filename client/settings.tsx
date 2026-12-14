import { useCallback, useMemo } from "react";
import { Text } from "react-native";
import {
  useSettings,
  useTranslation,
  type PluginSurfaceProps,
  type SettingsState,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { egoMobileSettings, EgoMobileSettingsSchema } from "../shared/settings";
import { messages } from "./messages";

const formatOptions = [
  { label: "WebP", value: "webp" },
  { label: "JPEG", value: "jpeg" },
] as const;

const qualityOptions = [
  { label: "Low", value: "low" },
  { label: "Medium", value: "medium" },
  { label: "High", value: "high" },
] as const;

type Settings = Extract<
  SettingsState<typeof EgoMobileSettingsSchema>,
  { status: "ready" }
>;

function Controls({ settings }: { settings: Settings }) {
  const { t } = useTranslation(messages);
  const change = useCallback(
    (patch: Partial<Settings["values"]>) => {
      void settings.save({ ...settings.values, ...patch }, settings.revision);
    },
    [settings],
  );
  return (
    <SettingsSection title={t("settings")}>
      <SettingsCard>
        <SettingsInput
          label={t("settingsPath")}
          hint={t("settingsPathHint")}
          initialValue={settings.values.egoBrowserPath}
          onChangeText={(text) => change({ egoBrowserPath: text })}
          disabled={settings.saving}
          error={settings.saveError}
        />
        <SettingsSelect
          label={t("settingsFormat")}
          value={settings.values.frameFormat}
          options={formatOptions}
          disabled={settings.saving}
          onValueChange={(value) => change({ frameFormat: value })}
        />
        <SettingsSelect
          label={t("settingsQuality")}
          value={settings.values.quality}
          options={qualityOptions}
          disabled={settings.saving}
          onValueChange={(value) => change({ quality: value })}
        />
        <SettingsSwitch
          label={t("settingsNotify")}
          value={settings.values.notifyOnHandoff}
          disabled={settings.saving}
          onValueChange={(value) => change({ notifyOnHandoff: value })}
        />
        <SettingsInput
          label={t("settingsPoll")}
          initialValue={String(settings.values.handoffPollSeconds)}
          onChangeText={(text) => {
            const parsed = Number(text);
            if (Number.isFinite(parsed)) change({ handoffPollSeconds: parsed });
          }}
          disabled={settings.saving}
        />
        <SettingsInput
          label={t("settingsProfile")}
          initialValue={settings.values.defaultProfileId}
          onChangeText={(text) => change({ defaultProfileId: text })}
          disabled={settings.saving}
        />
        <SettingsInput
          label={t("settingsIdle")}
          initialValue={String(settings.values.idleReleaseSeconds)}
          onChangeText={(text) => {
            const parsed = Number(text);
            if (Number.isFinite(parsed)) change({ idleReleaseSeconds: parsed });
          }}
          disabled={settings.saving}
        />
      </SettingsCard>
      <SettingsAction
        label="Reload settings"
        actionLabel="Reload"
        onPress={() => void settings.reload()}
      />
    </SettingsSection>
  );
}

export function EgoSettings({ theme }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(egoMobileSettings);
  const style = useMemo(() => ({ color: theme.colors.foreground }), [theme]);
  if (settings.status === "loading") return <Text style={style}>…</Text>;
  if (settings.status !== "ready") {
    return (
      <SettingsSection title={t("settings")}>
        <Text style={style}>{settings.error}</Text>
        <SettingsAction
          label="Try again"
          actionLabel="Reload"
          onPress={() => void settings.reload()}
        />
      </SettingsSection>
    );
  }
  return <Controls settings={settings} />;
}