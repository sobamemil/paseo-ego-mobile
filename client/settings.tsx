import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  useRpc,
  useSettings,
  useSubscription,
  useTranslation,
  type PluginSurfaceProps,
  type SettingsState,
} from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsAction,
  SettingsCard,
  SettingsSection,
  SettingsSelect,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import {
  egoProfilesListRpc,
  egoStatusRpc,
  egoSummarySubscription,
  type EgoProfile,
  type EgoSummaryEvent,
} from "../shared/contracts";
import {
  DEFAULT_SEARCH_ENGINE_URL,
  egoMobileDeviceSettings,
  egoMobileSettings,
  EgoMobileSettingsSchema,
  isValidSearchEngineUrl,
  type EgoMobileDeviceSettings,
} from "../shared/settings";
import { messages, translateError } from "./messages";
import {
  detectSearchEnginePreset,
  type IntervalField,
  parseInterval,
  SEARCH_ENGINE_PRESETS,
  type SearchEnginePresetId,
  searchEnginePresetUrl,
} from "./settings-draft";
import {
  CompactRefreshButton,
  HelpBubble,
  OptionLabel,
  OptionNumberRow,
  OptionSegmentedRow,
  OptionSwitchRow,
  OptionWithHelp,
  type ThemeColors,
} from "./settings-option-row";
import { displayProfile } from "./space-labels";

type Settings = Extract<
  SettingsState<typeof EgoMobileSettingsSchema>,
  { status: "ready" }
>;

interface HostStatusState {
  readonly loading: boolean;
  readonly checked: boolean;
  readonly available: boolean;
  readonly profiles: readonly EgoProfile[];
}

function HostStatusCard({
  colors,
  statusState,
  summary,
  onRefresh,
}: {
  colors: ThemeColors;
  statusState: HostStatusState;
  summary: EgoSummaryEvent | null;
  onRefresh(): void;
}) {
  const { t } = useTranslation(messages);
  const isChecking = !statusState.checked && !summary;
  const isConnected = statusState.checked
    ? statusState.available
    : Boolean(summary?.available);

  const dotColor = isChecking
    ? colors.foregroundMuted
    : isConnected
      ? colors.statusSuccess
      : colors.statusWarning;

  const title = isChecking
    ? t("statusChecking")
    : t(isConnected ? "statusConnected" : "statusDisconnected");

  const subtitle = useMemo(() => {
    if (isChecking) {
      return null;
    }
    if (!isConnected) {
      return t("statusOfflineHint");
    }
    const parts = [t("profileCount", { count: statusState.profiles.length })];
    if (summary?.available) {
      parts.push(t("spaceCount", { count: summary.totalSpaces }));
      if (summary.waitingCount > 0) {
        parts.push(t("waitingCount", { count: summary.waitingCount }));
      }
    }
    return parts.join(" · ");
  }, [isChecking, isConnected, statusState.profiles.length, summary, t]);

  return (
    <View
      style={{
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 12,
        paddingHorizontal: 14,
        paddingVertical: 12,
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 12,
      }}
    >
      <View
        style={{
          flex: 1,
          minWidth: 180,
          flexDirection: "row",
          alignItems: "center",
          gap: 10,
        }}
      >
        <View
          style={{
            width: 9,
            height: 9,
            borderRadius: 5,
            backgroundColor: dotColor,
            flexShrink: 0,
          }}
        />
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text
            style={{
              fontSize: 14,
              fontWeight: "600",
              color: colors.foreground,
            }}
          >
            {title}
          </Text>
          {!!subtitle && (
            <Text
              style={{
                fontSize: 12,
                lineHeight: 17,
                color: colors.foregroundMuted,
              }}
            >
              {subtitle}
            </Text>
          )}
        </View>
      </View>
      <CompactRefreshButton
        colors={colors}
        label={t("refresh")}
        disabled={statusState.loading}
        onPress={onRefresh}
      />
    </View>
  );
}

function IntervalInput({
  colors,
  label,
  helpKey,
  field,
  settings,
  onSave,
}: {
  colors: ThemeColors;
  label: string;
  helpKey: "settingsIdleHelp" | "settingsPollHelp";
  field: IntervalField;
  settings: Settings;
  onSave(value: number): Promise<boolean>;
}) {
  const { t } = useTranslation(messages);
  const saved = settings.values[field];
  const [draft, setDraft] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  const savedRef = useRef(saved);
  savedRef.current = saved;
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const lastSubmittedRef = useRef<number | null>(null);
  const committedValueRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (committedValueRef.current !== null && saved === committedValueRef.current) {
      committedValueRef.current = null;
      if (draftRef.current !== null && parseInterval(field, draftRef.current) === saved) {
        draftRef.current = null;
        setDraft(null);
      }
    }
  }, [field, saved]);

  const schema = EgoMobileSettingsSchema.shape[field].unwrap();
  const min = schema.minValue ?? 0;
  const max = schema.maxValue ?? 9999;

  const invalid =
    draft !== null && draft !== "" && parseInterval(field, draft) === null;
  const error = invalid
    ? t("settingsRange", { min: String(min), max: String(max) })
    : null;

  const updateDraft = (text: string) => {
    draftRef.current = text;
    setDraft(text);
  };

  const commit = async (source: "blur" | "submit") => {
    const current = draftRef.current;
    if (current === null || submittingRef.current) {
      return;
    }
    const parsed = parseInterval(field, current);
    if (parsed === null) {
      if (source === "blur") {
        draftRef.current = null;
        setDraft(null);
      }
      return;
    }
    if (parsed === savedRef.current) {
      draftRef.current = null;
      setDraft(null);
      return;
    }
    if (settings.saving || lastSubmittedRef.current === parsed) {
      return;
    }
    submittingRef.current = true;
    lastSubmittedRef.current = parsed;
    committedValueRef.current = parsed;
    const ok = await onSave(parsed);
    if (!mountedRef.current) {
      return;
    }
    submittingRef.current = false;
    lastSubmittedRef.current = null;
    if (!ok) {
      committedValueRef.current = null;
      return;
    }
    if (savedRef.current === parsed) {
      committedValueRef.current = null;
      if (draftRef.current === current) {
        draftRef.current = null;
        setDraft(null);
      }
    }
  };

  return (
    <OptionNumberRow
      colors={colors}
      label={label}
      aboutLabel={t("aboutOption", { label })}
      help={t(helpKey, { min: String(min), max: String(max) })}
      valueText={draft ?? String(saved)}
      unit={t("secondsUnit")}
      disabled={settings.saving}
      error={error}
      onChangeText={updateDraft}
      onCommit={(source) => {
        void commit(source);
      }}
    />
  );
}

function SearchEngineRow({
  colors,
  settings,
  onSave,
}: {
  colors: ThemeColors;
  settings: Settings;
  onSave(value: string): Promise<boolean>;
}) {
  const { t } = useTranslation(messages);
  const saved = settings.values.searchEngineUrl;
  const detected = detectSearchEnginePreset(saved);
  const [editingCustom, setEditingCustom] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const draftRef = useRef<string | null>(null);
  const savedRef = useRef(saved);
  savedRef.current = saved;
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const pendingCustomRef = useRef(false);
  const suppressBlurRef = useRef(false);
  const lastSubmittedRef = useRef<string | null>(null);
  const committedUrlRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (committedUrlRef.current !== null && saved === committedUrlRef.current) {
      const committed = committedUrlRef.current;
      committedUrlRef.current = null;
      if (
        draftRef.current !== null
        && (draftRef.current.trim() || DEFAULT_SEARCH_ENGINE_URL) === committed
      ) {
        draftRef.current = null;
        setDraft(null);
      }
      setEditingCustom(detectSearchEnginePreset(committed) === "custom");
    }
  }, [saved]);

  const showCustom = editingCustom || detected === "custom";
  const activePreset: SearchEnginePresetId = showCustom ? "custom" : detected;

  const selectPreset = (preset: SearchEnginePresetId) => {
    suppressBlurRef.current = false;
    if (preset === "custom") {
      setEditingCustom(true);
      if (detected !== "custom" && draftRef.current === null) {
        draftRef.current = "";
        setDraft("");
      }
      return;
    }
    pendingCustomRef.current = false;
    committedUrlRef.current = null;
    lastSubmittedRef.current = null;
    setEditingCustom(false);
    draftRef.current = null;
    setDraft(null);
    setError(null);
    const nextUrl = searchEnginePresetUrl(preset);
    if (!settings.saving && !submittingRef.current && nextUrl !== savedRef.current) {
      void onSave(nextUrl);
    }
  };

  const commitCustom = async (source: "blur" | "submit") => {
    if (source === "blur" && suppressBlurRef.current) {
      return;
    }
    if (submittingRef.current || pendingCustomRef.current) {
      return;
    }
    const current = draftRef.current;
    if (current === null) {
      if (source === "blur" && detected !== "custom") {
        setEditingCustom(false);
      }
      return;
    }
    if (!isValidSearchEngineUrl(current)) {
      setError(t("settingsSearchEngineInvalid"));
      return;
    }
    setError(null);
    const normalized = current.trim() || DEFAULT_SEARCH_ENGINE_URL;
    if (normalized === savedRef.current) {
      draftRef.current = null;
      setDraft(null);
      setEditingCustom(detectSearchEnginePreset(normalized) === "custom");
      return;
    }
    if (settings.saving || lastSubmittedRef.current === normalized) {
      return;
    }
    submittingRef.current = true;
    pendingCustomRef.current = true;
    lastSubmittedRef.current = normalized;
    committedUrlRef.current = normalized;
    const ok = await onSave(normalized);
    if (!mountedRef.current) {
      return;
    }
    submittingRef.current = false;
    pendingCustomRef.current = false;
    lastSubmittedRef.current = null;
    if (!ok) {
      committedUrlRef.current = null;
      return;
    }
    if (savedRef.current === normalized) {
      committedUrlRef.current = null;
      if (draftRef.current === current) {
        draftRef.current = null;
        setDraft(null);
      }
      setEditingCustom(detectSearchEnginePreset(normalized) === "custom");
    }
  };

  const chips: readonly { id: SearchEnginePresetId; label: string }[] = [
    ...SEARCH_ENGINE_PRESETS.map((preset) => ({ id: preset.id, label: preset.label })),
    { id: "custom", label: t("searchEngineCustom") },
  ];

  return (
    <View style={{ paddingHorizontal: 14, paddingVertical: 10, gap: 10 }}>
      <OptionLabel
        colors={colors}
        label={t("settingsSearchEngine")}
        aboutLabel={t("aboutOption", { label: t("settingsSearchEngine") })}
        open={helpOpen}
        onToggleHelp={() => setHelpOpen((current) => !current)}
      />

      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {chips.map((chip) => {
          const selected = chip.id === activePreset;
          return (
            <Pressable
              key={chip.id}
              accessibilityRole="button"
              accessibilityLabel={chip.label}
              accessibilityState={{ selected, disabled: settings.saving }}
              disabled={settings.saving}
              onPressIn={() => {
                suppressBlurRef.current = true;
              }}
              onPressOut={() => {
                setTimeout(() => {
                  suppressBlurRef.current = false;
                }, 0);
              }}
              onPress={() => selectPreset(chip.id)}
              style={({ pressed }) => ({
                minHeight: 34,
                paddingHorizontal: 12,
                borderRadius: 17,
                borderWidth: 1,
                borderColor: selected ? colors.accent : colors.border,
                backgroundColor: selected ? colors.accent : colors.surface2,
                alignItems: "center",
                justifyContent: "center",
                opacity: settings.saving ? 0.45 : pressed ? 0.72 : 1,
              })}
            >
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: selected ? "600" : "500",
                  color: selected ? colors.accentForeground : colors.foreground,
                }}
              >
                {chip.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {showCustom && (
        <View style={{ gap: 6 }}>
          <View
            style={{
              backgroundColor: colors.surface2,
              borderWidth: 1,
              borderColor: error ? colors.statusDanger : colors.border,
              borderRadius: 8,
              paddingHorizontal: 12,
              minHeight: 40,
              justifyContent: "center",
              width: "100%",
              minWidth: 0,
            }}
          >
            <TextInput
              accessibilityLabel={t("settingsSearchEngine")}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              returnKeyType="done"
              editable={!settings.saving}
              value={draft ?? (detected === "custom" ? saved : "")}
              placeholder={DEFAULT_SEARCH_ENGINE_URL}
              placeholderTextColor={colors.foregroundMuted}
              onChangeText={(text) => {
                draftRef.current = text;
                setDraft(text);
                if (error && isValidSearchEngineUrl(text)) {
                  setError(null);
                }
              }}
              onBlur={() => {
                void commitCustom("blur");
              }}
              onSubmitEditing={() => {
                void commitCustom("submit");
              }}
              style={{
                color: colors.foreground,
                fontSize: 13,
                paddingVertical: 6,
                width: "100%",
                minWidth: 0,
              }}
            />
          </View>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
            {t("settingsSearchEngineHint")}
          </Text>
          {!!error && (
            <Text style={{ fontSize: 12, color: colors.statusDanger }}>
              {error}
            </Text>
          )}
        </View>
      )}

      {helpOpen && <HelpBubble colors={colors} text={t("settingsSearchEngineHelp")} />}
    </View>
  );
}

function AdvancedPathRow({
  colors,
  settings,
  onSave,
}: {
  colors: ThemeColors;
  settings: Settings;
  onSave(value: string): Promise<boolean>;
}) {
  const { t } = useTranslation(messages);
  const saved = settings.values.egoBrowserPath;
  const hasCustomPath = Boolean(saved.trim());
  const [expanded, setExpanded] = useState(() => hasCustomPath);
  const [helpOpen, setHelpOpen] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  const savedRef = useRef(saved);
  savedRef.current = saved;
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const lastSubmittedRef = useRef<string | null>(null);
  const committedPathRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (committedPathRef.current !== null && saved === committedPathRef.current) {
      committedPathRef.current = null;
      if (draftRef.current !== null && draftRef.current.trim() === saved) {
        draftRef.current = null;
        setDraft(null);
      }
    }
  }, [saved]);

  const commit = async () => {
    const current = draftRef.current;
    if (current === null || submittingRef.current) {
      return;
    }
    const next = current.trim();
    if (next === savedRef.current) {
      draftRef.current = null;
      setDraft(null);
      return;
    }
    if (settings.saving || lastSubmittedRef.current === next) {
      return;
    }
    submittingRef.current = true;
    lastSubmittedRef.current = next;
    committedPathRef.current = next;
    const ok = await onSave(next);
    if (!mountedRef.current) {
      return;
    }
    submittingRef.current = false;
    lastSubmittedRef.current = null;
    if (!ok) {
      committedPathRef.current = null;
      return;
    }
    if (savedRef.current === next) {
      committedPathRef.current = null;
      if (draftRef.current === current) {
        draftRef.current = null;
        setDraft(null);
      }
    }
  };

  return (
    <View style={{ paddingHorizontal: 14, paddingVertical: 10, gap: 8 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
        }}
      >
        <OptionLabel
          colors={colors}
          label={t("settingsPath")}
          aboutLabel={t("aboutOption", { label: t("settingsPath") })}
          open={helpOpen}
          onToggleHelp={() => setHelpOpen((current) => !current)}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("settingsPath")}
          accessibilityState={{ expanded }}
          hitSlop={6}
          onPress={() => setExpanded((current) => !current)}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 9,
            paddingVertical: 4,
            borderRadius: 8,
            backgroundColor: colors.surface2,
            borderWidth: 1,
            borderColor: colors.border,
            flexShrink: 0,
            opacity: pressed ? 0.72 : 1,
          })}
        >
          <Text
            style={{
              fontSize: 12,
              fontWeight: "500",
              color: hasCustomPath ? colors.foreground : colors.foregroundMuted,
            }}
          >
            {t(hasCustomPath ? "pathCustomBadge" : "pathAutoBadge")}
          </Text>
          <Icon
            name={expanded ? "ChevronUp" : "ChevronDown"}
            size={14}
            color={colors.foregroundMuted}
          />
        </Pressable>
      </View>

      {expanded && (
        <View style={{ gap: 6 }}>
          <View
            style={{
              backgroundColor: colors.surface2,
              borderWidth: 1,
              borderColor: colors.border,
              borderRadius: 8,
              paddingHorizontal: 12,
              minHeight: 40,
              justifyContent: "center",
              width: "100%",
              minWidth: 0,
            }}
          >
            <TextInput
              accessibilityLabel={t("settingsPath")}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="done"
              editable={!settings.saving}
              value={draft ?? saved}
              placeholder={t("settingsPathHint")}
              placeholderTextColor={colors.foregroundMuted}
              onChangeText={(text) => {
                draftRef.current = text;
                setDraft(text);
              }}
              onBlur={() => {
                void commit();
              }}
              onSubmitEditing={() => {
                void commit();
              }}
              style={{
                color: colors.foreground,
                fontSize: 13,
                paddingVertical: 6,
                width: "100%",
                minWidth: 0,
              }}
            />
          </View>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
            {t("settingsPathHint")}
          </Text>
        </View>
      )}

      {helpOpen && <HelpBubble colors={colors} text={t("settingsPathHelp")} />}
    </View>
  );
}

function DefaultProfileOfflineRow({ colors }: { colors: ThemeColors }) {
  const { t } = useTranslation(messages);
  const [helpOpen, setHelpOpen] = useState(false);
  return (
    <View style={{ paddingHorizontal: 14, paddingVertical: 10, gap: 6 }}>
      <OptionLabel
        colors={colors}
        label={t("defaultProfile")}
        aboutLabel={t("aboutOption", { label: t("defaultProfile") })}
        open={helpOpen}
        onToggleHelp={() => setHelpOpen((current) => !current)}
      />
      <Text style={{ fontSize: 12, lineHeight: 17, color: colors.foregroundMuted }}>
        {t("profilesOffline")}
      </Text>
      {helpOpen && <HelpBubble colors={colors} text={t("defaultProfileHelp")} />}
    </View>
  );
}

function Controls({
  settings,
  theme,
  layout,
}: {
  settings: Settings;
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
}) {
  const { t } = useTranslation(messages);
  const { colors } = theme;
  const getStatus = useRpc(egoStatusRpc);
  const listProfiles = useRpc(egoProfilesListRpc);
  const [summary, setSummary] = useState<EgoSummaryEvent | null>(null);
  useSubscription(egoSummarySubscription, {}, setSummary);
  const deviceSettings = useSettings(egoMobileDeviceSettings);
  const deviceReady = deviceSettings.status === "ready";
  const deviceValues: EgoMobileDeviceSettings = deviceReady
    ? deviceSettings.values
    : { displayMode: "auto", autoFocusDesktopApp: true };
  const deviceDisabled = !deviceReady || deviceSettings.saving;

  const [statusState, setStatusState] = useState<HostStatusState>({
    loading: true,
    checked: false,
    available: false,
    profiles: [],
  });

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadHostStatus = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setStatusState((previous) => ({ ...previous, loading: true }));
    try {
      const statusResult = await getStatus({});
      if (!mountedRef.current || requestSeqRef.current !== seq) {
        return;
      }
      if (!statusResult.available) {
        setStatusState({
          loading: false,
          checked: true,
          available: false,
          profiles: [],
        });
        return;
      }
      const profilesResult = await listProfiles({}).catch(() => ({
        available: true,
        profiles: [] as EgoProfile[],
      }));
      if (!mountedRef.current || requestSeqRef.current !== seq) {
        return;
      }
      setStatusState({
        loading: false,
        checked: true,
        available: true,
        profiles: profilesResult.profiles,
      });
    } catch {
      if (!mountedRef.current || requestSeqRef.current !== seq) {
        return;
      }
      setStatusState({
        loading: false,
        checked: true,
        available: false,
        profiles: [],
      });
    }
  }, [getStatus, listProfiles]);

  useEffect(() => {
    void loadHostStatus();
  }, [loadHostStatus]);

  const formatOptions = [
    { label: t("formatJpeg"), value: "jpeg" },
    { label: t("formatWebp"), value: "webp" },
  ] as const;

  const qualityOptions = [
    { label: t("qualityLow"), value: "low" },
    { label: t("qualityMedium"), value: "medium" },
    { label: t("qualityHigh"), value: "high" },
  ] as const;

  const displayModeOptions = [
    { label: t("displayModeAuto"), value: "auto" },
    { label: t("displayModeDesktopApp"), value: "desktop_app" },
    { label: t("displayModeMobileStream"), value: "mobile_stream" },
    { label: t("displayModeHidden"), value: "hidden" },
  ] as const;

  const profileOptions = useMemo(() => {
    const base = [
      { label: t("defaultProfileAuto"), value: "" },
      ...statusState.profiles.map((profile, index) => ({
        label: displayProfile(profile.name, t("defaultProfile"), index),
        value: profile.id,
      })),
    ];
    const savedId = settings.values.defaultProfileId;
    if (savedId && !base.some((option) => option.value === savedId)) {
      return [...base, { label: t("savedProfileMissing"), value: savedId }];
    }
    return base;
  }, [statusState.profiles, settings.values.defaultProfileId, t]);

  const change = useCallback(
    async (patch: Partial<Settings["values"]>): Promise<boolean> => {
      const ok = await settings.save(
        { ...settings.values, ...patch },
        settings.revision,
      );
      if (ok && "egoBrowserPath" in patch) {
        void loadHostStatus();
      }
      return ok;
    },
    [loadHostStatus, settings],
  );

  const changeDevice = useCallback(
    async (patch: Partial<EgoMobileDeviceSettings>): Promise<void> => {
      if (deviceSettings.status !== "ready") {
        return;
      }
      await deviceSettings.save(
        { ...deviceSettings.values, ...patch },
        deviceSettings.revision,
      );
    },
    [deviceSettings],
  );

  const handleRefresh = useCallback(() => {
    void settings.reload();
    void loadHostStatus();
  }, [loadHostStatus, settings]);

  const profilesAvailable = statusState.checked
    ? statusState.available
    : Boolean(summary?.available);

  return (
    <View style={{ gap: layout.compact ? 14 : 18 }}>
      <HostStatusCard
        colors={colors}
        statusState={statusState}
        summary={summary}
        onRefresh={handleRefresh}
      />

      {!!settings.saveError && (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingHorizontal: 12,
            paddingVertical: 10,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: colors.statusDanger,
            backgroundColor: colors.surface1,
          }}
        >
          <Icon name="AlertCircle" size={16} color={colors.statusDanger} />
          <Text style={{ flex: 1, fontSize: 13, color: colors.statusDanger }}>
            {translateError(t, settings.saveError, "requestFailed")}
          </Text>
        </View>
      )}

      <SettingsSection title={t("sectionThisDevice")}>
        <SettingsCard>
          <OptionSegmentedRow
            colors={colors}
            compact={layout.compact}
            label={t("settingsDisplayMode")}
            aboutLabel={t("aboutOption", { label: t("settingsDisplayMode") })}
            help={t("settingsDisplayModeHelp")}
            value={deviceValues.displayMode}
            options={displayModeOptions}
            disabled={deviceDisabled}
            onValueChange={(value) => void changeDevice({ displayMode: value })}
          />
          <OptionSwitchRow
            colors={colors}
            label={t("settingsAutoFocusDesktopApp")}
            aboutLabel={t("aboutOption", { label: t("settingsAutoFocusDesktopApp") })}
            help={t("settingsAutoFocusDesktopAppHelp")}
            value={deviceValues.autoFocusDesktopApp}
            disabled={deviceDisabled}
            onValueChange={(value) => void changeDevice({ autoFocusDesktopApp: value })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("sectionDisplay")}>
        <SettingsCard>
          <OptionSegmentedRow
            colors={colors}
            compact={layout.compact}
            label={t("settingsFormat")}
            aboutLabel={t("aboutOption", { label: t("settingsFormat") })}
            help={t("settingsFormatHelp")}
            value={settings.values.frameFormat}
            options={formatOptions}
            disabled={settings.saving}
            onValueChange={(value) => change({ frameFormat: value })}
          />
          <OptionSegmentedRow
            colors={colors}
            compact={layout.compact}
            label={t("settingsQuality")}
            aboutLabel={t("aboutOption", { label: t("settingsQuality") })}
            help={t("settingsQualityHelp")}
            value={settings.values.quality}
            options={qualityOptions}
            disabled={settings.saving}
            onValueChange={(value) => change({ quality: value })}
          />
          <IntervalInput
            colors={colors}
            label={t("settingsIdle")}
            helpKey="settingsIdleHelp"
            field="idleReleaseSeconds"
            settings={settings}
            onSave={(value) => change({ idleReleaseSeconds: value })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("sectionHandoff")}>
        <SettingsCard>
          <OptionSwitchRow
            colors={colors}
            label={t("settingsAgentBinding")}
            aboutLabel={t("aboutOption", { label: t("settingsAgentBinding") })}
            help={t("settingsAgentBindingHelp")}
            value={settings.values.enableAgentBindingHook}
            disabled={settings.saving}
            onValueChange={(value) => change({ enableAgentBindingHook: value })}
          />
          <OptionSwitchRow
            colors={colors}
            label={t("settingsAutoResume")}
            aboutLabel={t("aboutOption", { label: t("settingsAutoResume") })}
            help={t("settingsAutoResumeHelp")}
            value={settings.values.autoResumeAgent}
            disabled={settings.saving}
            onValueChange={(value) => change({ autoResumeAgent: value })}
          />
          <OptionSwitchRow
            colors={colors}
            label={t("settingsUnassignedBanner")}
            aboutLabel={t("aboutOption", { label: t("settingsUnassignedBanner") })}
            help={t("settingsUnassignedBannerHelp")}
            value={settings.values.showUnassignedBanner}
            disabled={settings.saving}
            onValueChange={(value) => change({ showUnassignedBanner: value })}
          />
          <OptionSwitchRow
            colors={colors}
            label={t("settingsNotify")}
            aboutLabel={t("aboutOption", { label: t("settingsNotify") })}
            help={t("settingsNotifyHelp")}
            value={settings.values.notifyOnHandoff}
            disabled={settings.saving}
            onValueChange={(value) => change({ notifyOnHandoff: value })}
          />
          <IntervalInput
            colors={colors}
            label={t("settingsPoll")}
            helpKey="settingsPollHelp"
            field="handoffPollSeconds"
            settings={settings}
            onSave={(value) => change({ handoffPollSeconds: value })}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("sectionBrowser")}>
        <SettingsCard>
          {profilesAvailable ? (
            <OptionWithHelp
              colors={colors}
              aboutLabel={t("aboutOption", { label: t("defaultProfile") })}
              help={t("defaultProfileHelp")}
            >
              <SettingsSelect
                label={t("defaultProfile")}
                value={settings.values.defaultProfileId}
                options={profileOptions}
                disabled={settings.saving}
                onValueChange={(value) => change({ defaultProfileId: value })}
              />
            </OptionWithHelp>
          ) : (
            <DefaultProfileOfflineRow colors={colors} />
          )}
          <SearchEngineRow
            colors={colors}
            settings={settings}
            onSave={(value) => change({ searchEngineUrl: value })}
          />
          <AdvancedPathRow
            colors={colors}
            settings={settings}
            onSave={(value) => change({ egoBrowserPath: value })}
          />
        </SettingsCard>
      </SettingsSection>
    </View>
  );
}

export function EgoSettings({ theme, layout }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(egoMobileSettings);
  const style = useMemo(() => ({ color: theme.colors.foreground }), [theme]);

  if (settings.status === "loading") {
    return <Text style={style}>…</Text>;
  }
  if (settings.status !== "ready") {
    return (
      <SettingsSection title={t("settings")}>
        <Text style={style}>{translateError(t, settings.error, "requestFailed")}</Text>
        <SettingsAction
          label={t("tryAgain")}
          actionLabel={t("reload")}
          onPress={() => void settings.reload()}
        />
      </SettingsSection>
    );
  }
  return <Controls settings={settings} theme={theme} layout={layout} />;
}
