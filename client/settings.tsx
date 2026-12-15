import { useCallback, useEffect, useMemo, useState } from "react";
import { Text } from "react-native";
import {
  useRpc,
  useSettings,
  useTranslation,
  type PluginSurfaceProps,
  type SettingsState,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { egoProfilesListRpc, type EgoProfile } from "../shared/contracts";
import {
  DEFAULT_SEARCH_ENGINE_URL,
  egoMobileSettings,
  EgoMobileSettingsSchema,
  isValidSearchEngineUrl,
} from "../shared/settings";
import { messages } from "./messages";
import { type IntervalField, parseInterval } from "./settings-draft";
import { displayProfile } from "./space-labels";

type Settings = Extract<
  SettingsState<typeof EgoMobileSettingsSchema>,
  { status: "ready" }
>;

interface IntervalProps {
  label: string;
  field: IntervalField;
  settings: Settings;
  theme: PluginSurfaceProps["theme"];
  onSave(value: number): void;
}

interface SearchEngineProps {
  settings: Settings;
  theme: PluginSurfaceProps["theme"];
  onSave(value: string): void;
}

interface ProfilesLoadState {
  readonly available: boolean;
  readonly profiles: readonly EgoProfile[];
}

function IntervalInput({ label, field, settings, theme, onSave }: IntervalProps) {
  const { t } = useTranslation(messages);
  const saved = settings.values[field];
  const [draft, setDraft] = useState<string | null>(null);
  const schema = EgoMobileSettingsSchema.shape[field].unwrap();
  const finish = () => {
    if (draft === null) {
      return;
    }
    setDraft(null);
    const parsed = parseInterval(field, draft);
    if (!settings.saving && parsed !== null && parsed !== saved) {
      onSave(parsed);
    }
  };
  return (
    <SettingsRow label={label} hint={t("settingsRange", { min: String(schema.minValue), max: String(schema.maxValue) })}>
      <TextInput
        accessibilityLabel={label}
        keyboardType="number-pad"
        editable={!settings.saving}
        value={draft ?? String(saved)}
        onChangeText={setDraft}
        onBlur={finish}
        style={{ color: theme.colors.foreground, minWidth: 68, minHeight: 44, textAlign: "right" }}
      />
    </SettingsRow>
  );
}

function SearchEngineInput({ settings, theme, onSave }: SearchEngineProps) {
  const { t } = useTranslation(messages);
  const saved = settings.values.searchEngineUrl;
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const finish = () => {
    if (draft === null) {
      return;
    }
    if (!isValidSearchEngineUrl(draft)) {
      setError(t("settingsSearchEngineInvalid"));
      return;
    }
    setError(null);
    const normalized = draft.trim() || DEFAULT_SEARCH_ENGINE_URL;
    setDraft(null);
    if (!settings.saving && normalized !== saved) {
      onSave(normalized);
    }
  };
  return (
    <SettingsRow
      label={t("settingsSearchEngine")}
      hint={t("settingsSearchEngineHint")}
      error={error}
    >
      <TextInput
        accessibilityLabel={t("settingsSearchEngine")}
        autoCapitalize="none"
        autoCorrect={false}
        keyboardType="url"
        editable={!settings.saving}
        value={draft ?? saved}
        placeholder={DEFAULT_SEARCH_ENGINE_URL}
        placeholderTextColor={theme.colors.foregroundMuted}
        onChangeText={(text) => {
          setDraft(text);
          if (error && isValidSearchEngineUrl(text)) {
            setError(null);
          }
        }}
        onBlur={finish}
        style={{
          color: theme.colors.foreground,
          minWidth: 160,
          maxWidth: 260,
          minHeight: 44,
          textAlign: "right",
        }}
      />
    </SettingsRow>
  );
}

function Controls({ settings, theme }: { settings: Settings; theme: PluginSurfaceProps["theme"] }) {
  const { t } = useTranslation(messages);
  const listProfiles = useRpc(egoProfilesListRpc);
  const [profilesState, setProfilesState] = useState<ProfilesLoadState>({
    available: false,
    profiles: [],
  });

  const loadProfiles = useCallback(() => {
    void listProfiles({})
      .then((result) => {
        setProfilesState({ available: result.available, profiles: result.profiles });
      })
      .catch(() => {
        setProfilesState({ available: false, profiles: [] });
      });
  }, [listProfiles]);

  useEffect(() => {
    loadProfiles();
  }, [loadProfiles]);

  const formatOptions = [
    { label: t("formatJpeg"), value: "jpeg" },
    { label: t("formatWebp"), value: "webp" },
  ] as const;
  const qualityOptions = [
    { label: t("qualityLow"), value: "low" },
    { label: t("qualityMedium"), value: "medium" },
    { label: t("qualityHigh"), value: "high" },
  ] as const;

  const profileOptions = useMemo(() => {
    const base = [
      { label: t("defaultProfileAuto"), value: "" },
      ...profilesState.profiles.map((profile, index) => ({
        label: displayProfile(profile.name, t("defaultProfile"), index),
        value: profile.id,
      })),
    ];
    const savedId = settings.values.defaultProfileId;
    if (savedId && !base.some((option) => option.value === savedId)) {
      return [...base, { label: t("savedProfileMissing"), value: savedId }];
    }
    return base;
  }, [profilesState.profiles, settings.values.defaultProfileId, t]);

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
        <IntervalInput
          label={t("settingsPoll")}
          field="handoffPollSeconds"
          settings={settings}
          theme={theme}
          onSave={(value) => change({ handoffPollSeconds: value })}
        />
        {profilesState.available ? (
          <SettingsSelect
            label={t("defaultProfile")}
            value={settings.values.defaultProfileId}
            options={profileOptions}
            disabled={settings.saving}
            onValueChange={(value) => change({ defaultProfileId: value })}
          />
        ) : (
          <SettingsRow
            label={t("defaultProfile")}
            hint={t("profilesOffline")}
          />
        )}
        <IntervalInput
          label={t("settingsIdle")}
          field="idleReleaseSeconds"
          settings={settings}
          theme={theme}
          onSave={(value) => change({ idleReleaseSeconds: value })}
        />
        <SettingsSwitch
          label={t("settingsAgentBinding")}
          hint={t("settingsAgentBindingHint")}
          value={settings.values.enableAgentBindingHook}
          disabled={settings.saving}
          onValueChange={(value) => change({ enableAgentBindingHook: value })}
        />
        <SettingsSwitch
          label={t("settingsUnassignedBanner")}
          hint={t("settingsUnassignedBannerHint")}
          value={settings.values.showUnassignedBanner}
          disabled={settings.saving}
          onValueChange={(value) => change({ showUnassignedBanner: value })}
        />
        <SearchEngineInput
          settings={settings}
          theme={theme}
          onSave={(value) => change({ searchEngineUrl: value })}
        />
      </SettingsCard>
      <SettingsAction
        label={t("reloadSettings")}
        actionLabel={t("reload")}
        onPress={() => {
          void settings.reload();
          loadProfiles();
        }}
      />
    </SettingsSection>
  );
}

export function EgoSettings({ theme }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(egoMobileSettings);
  const style = useMemo(() => ({ color: theme.colors.foreground }), [theme]);
  if (settings.status === "loading") {
    return <Text style={style}>…</Text>;
  }
  if (settings.status !== "ready") {
    return (
      <SettingsSection title={t("settings")}>
        <Text style={style}>{settings.error}</Text>
        <SettingsAction
          label={t("tryAgain")}
          actionLabel={t("reload")}
          onPress={() => void settings.reload()}
        />
      </SettingsSection>
    );
  }
  return <Controls settings={settings} theme={theme} />;
}
