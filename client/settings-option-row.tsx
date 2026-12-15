import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";

export type ThemeColors = PluginSurfaceProps["theme"]["colors"];

export function InfoTipButton({
  colors,
  label,
  open,
  onPress,
}: {
  colors: ThemeColors;
  label: string;
  open: boolean;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ expanded: open }}
      hitSlop={8}
      onPress={onPress}
      style={({ pressed }) => ({
        flexShrink: 0,
        width: 24,
        height: 24,
        borderRadius: 12,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: open ? colors.surface2 : "transparent",
        opacity: pressed ? 0.65 : 1,
      })}
    >
      <Text
        style={{
          fontSize: 13,
          fontWeight: "600",
          color: open ? colors.foreground : colors.foregroundMuted,
        }}
      >
        ⓘ
      </Text>
    </Pressable>
  );
}

export function HelpBubble({ colors, text }: { colors: ThemeColors; text: string }) {
  return (
    <View
      style={{
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 8,
        backgroundColor: colors.surface2,
      }}
    >
      <Text style={{ fontSize: 12, lineHeight: 17, color: colors.foregroundMuted }}>
        {text}
      </Text>
    </View>
  );
}

export function OptionLabel({
  colors,
  label,
  aboutLabel,
  open,
  onToggleHelp,
}: {
  colors: ThemeColors;
  label: string;
  aboutLabel: string;
  open: boolean;
  onToggleHelp(): void;
}) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        flexShrink: 1,
        minWidth: 0,
        gap: 4,
      }}
    >
      <Text
        style={{
          flexShrink: 1,
          fontSize: 14,
          fontWeight: "600",
          color: colors.foreground,
        }}
      >
        {label}
      </Text>
      <InfoTipButton
        colors={colors}
        label={aboutLabel}
        open={open}
        onPress={onToggleHelp}
      />
    </View>
  );
}

export function CompactSwitch({
  colors,
  label,
  checked,
  disabled,
  onChange,
}: {
  colors: ThemeColors;
  label: string;
  checked: boolean;
  disabled: boolean;
  onChange(checked: boolean): void;
}) {
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked, disabled }}
      disabled={disabled}
      hitSlop={8}
      onPress={() => onChange(!checked)}
      style={({ pressed }) => ({
        flexShrink: 0,
        width: 36,
        height: 22,
        borderRadius: 11,
        borderWidth: 1,
        paddingHorizontal: 2,
        borderColor: checked ? colors.accent : colors.border,
        backgroundColor: checked ? colors.accent : colors.surface2,
        alignItems: checked ? "flex-end" : "flex-start",
        justifyContent: "center",
        opacity: disabled ? 0.45 : pressed ? 0.72 : 1,
      })}
    >
      <View
        style={{
          width: 16,
          height: 16,
          borderRadius: 8,
          backgroundColor: checked ? colors.accentForeground : colors.foregroundMuted,
        }}
      />
    </Pressable>
  );
}

export function OptionSwitchRow({
  colors,
  label,
  aboutLabel,
  help,
  value,
  disabled,
  onValueChange,
}: {
  colors: ThemeColors;
  label: string;
  aboutLabel: string;
  help: string;
  value: boolean;
  disabled: boolean;
  onValueChange(value: boolean): void;
}) {
  const [open, setOpen] = useState(false);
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
          label={label}
          aboutLabel={aboutLabel}
          open={open}
          onToggleHelp={() => setOpen((current) => !current)}
        />
        <CompactSwitch
          colors={colors}
          label={label}
          checked={value}
          disabled={disabled}
          onChange={onValueChange}
        />
      </View>
      {open && <HelpBubble colors={colors} text={help} />}
    </View>
  );
}

export function OptionSegmentedRow<Value extends string>({
  colors,
  compact,
  label,
  aboutLabel,
  help,
  value,
  options,
  disabled,
  onValueChange,
}: {
  colors: ThemeColors;
  compact: boolean;
  label: string;
  aboutLabel: string;
  help: string;
  value: Value;
  options: readonly { label: string; value: Value }[];
  disabled: boolean;
  onValueChange(value: Value): void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <View style={{ paddingHorizontal: 14, paddingVertical: 10, gap: 8 }}>
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
        }}
      >
        <OptionLabel
          colors={colors}
          label={label}
          aboutLabel={aboutLabel}
          open={open}
          onToggleHelp={() => setOpen((current) => !current)}
        />
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            backgroundColor: colors.surface2,
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: 9,
            padding: 2,
            gap: 2,
            maxWidth: "100%",
          }}
        >
          {options.map((option) => {
            const selected = option.value === value;
            return (
              <Pressable
                key={option.value}
                accessibilityRole="button"
                accessibilityLabel={option.label}
                accessibilityState={{ selected, disabled }}
                disabled={disabled}
                onPress={() => {
                  if (!selected) {
                    onValueChange(option.value);
                  }
                }}
                style={({ pressed }) => ({
                  minHeight: 30,
                  paddingHorizontal: compact ? 10 : 12,
                  borderRadius: 7,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: selected ? colors.accent : "transparent",
                  opacity: disabled ? 0.45 : pressed ? 0.72 : 1,
                })}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: selected ? "600" : "500",
                    color: selected ? colors.accentForeground : colors.foregroundMuted,
                  }}
                >
                  {option.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>
      {open && <HelpBubble colors={colors} text={help} />}
    </View>
  );
}

export function OptionNumberRow({
  colors,
  label,
  aboutLabel,
  help,
  valueText,
  unit,
  disabled,
  error,
  onChangeText,
  onCommit,
}: {
  colors: ThemeColors;
  label: string;
  aboutLabel: string;
  help: string;
  valueText: string;
  unit: string;
  disabled: boolean;
  error: string | null;
  onChangeText(text: string): void;
  onCommit(source: "blur" | "submit"): void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <View style={{ paddingHorizontal: 14, paddingVertical: 10, gap: 8 }}>
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
        }}
      >
        <OptionLabel
          colors={colors}
          label={label}
          aboutLabel={aboutLabel}
          open={open}
          onToggleHelp={() => setOpen((current) => !current)}
        />
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            backgroundColor: colors.surface2,
            borderWidth: 1,
            borderColor: error ? colors.statusDanger : colors.border,
            borderRadius: 8,
            paddingHorizontal: 10,
            minHeight: 36,
            gap: 6,
            flexShrink: 0,
            maxWidth: "100%",
          }}
        >
          <TextInput
            accessibilityLabel={label}
            keyboardType="number-pad"
            returnKeyType="done"
            maxLength={5}
            editable={!disabled}
            value={valueText}
            onChangeText={onChangeText}
            onBlur={() => onCommit("blur")}
            onSubmitEditing={() => onCommit("submit")}
            style={{
              color: colors.foreground,
              fontSize: 14,
              fontWeight: "600",
              width: 60,
              minWidth: 42,
              maxWidth: 72,
              paddingVertical: 4,
              textAlign: "right",
            }}
          />
          <Text
            style={{
              fontSize: 12,
              fontWeight: "600",
              color: colors.foregroundMuted,
            }}
          >
            {unit}
          </Text>
        </View>
      </View>
      {!!error && (
        <Text style={{ fontSize: 12, color: colors.statusDanger }}>{error}</Text>
      )}
      {open && <HelpBubble colors={colors} text={help} />}
    </View>
  );
}

export function OptionWithHelp({
  colors,
  aboutLabel,
  help,
  children,
}: {
  colors: ThemeColors;
  aboutLabel: string;
  help: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <View>
      <View style={{ minWidth: 0 }}>{children}</View>
      <View
        style={{
          paddingHorizontal: 14,
          paddingTop: 2,
          paddingBottom: open ? 6 : 8,
          flexDirection: "row",
          alignItems: "center",
        }}
      >
        <InfoTipButton
          colors={colors}
          label={aboutLabel}
          open={open}
          onPress={() => setOpen((current) => !current)}
        />
      </View>
      {open && (
        <View style={{ paddingHorizontal: 14, paddingBottom: 10 }}>
          <HelpBubble colors={colors} text={help} />
        </View>
      )}
    </View>
  );
}

export function CompactRefreshButton({
  colors,
  label,
  disabled,
  onPress,
}: {
  colors: ThemeColors;
  label: string;
  disabled?: boolean;
  onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 34,
        paddingHorizontal: 11,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        flexShrink: 0,
        opacity: disabled ? 0.5 : pressed ? 0.72 : 1,
      })}
    >
      <Icon name="RotateCw" size={14} color={colors.foreground} />
      <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>
        {label}
      </Text>
    </Pressable>
  );
}
