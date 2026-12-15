import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import {
  Platform,
  Pressable,
  Text,
  TextInput,
  View,
  type NativeSyntheticEvent,
  type TextInputKeyPressEventData,
} from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { EgoInputEvent } from "../shared/contracts";
import { keyboardTypes, shouldSuppressUtilityBlur, type DrawerState } from "../shared/browser";
import { createDirectInputQueue, MAX_INSERT_LENGTH, SENTINEL, type DirectInputQueue } from "../shared/direct-input";
import { messages } from "./messages";
import { isWeb, scheduleWebRefocus } from "./web";

const UTILITY_KEYS = [
  ["Tab", "tab", "Tab"],
  ["Escape", "escape", "Esc"],
  ["Backspace", "backspace", "⌫"],
] as const;

const KEY_HIT_SLOP = { top: 6, bottom: 6, left: 4, right: 4 } as const;
const CLOSE_HIT_SLOP = { top: 6, bottom: 6, left: 8, right: 6 } as const;

interface DirectKeyboardProps {
  theme: PluginTheme;
  state: DrawerState;
  setState: Dispatch<SetStateAction<DrawerState>>;
  disabled: boolean;
  resetSeq?: number;
  onInput(event: EgoInputEvent): Promise<boolean>;
  onClose(): void;
}

interface BufferState {
  readonly text: string;
  readonly rev: number;
}

function shouldUseSentinel(masked: boolean): boolean {
  // Never use SENTINEL on iOS (breaks secureTextEntry and Korean IME markedTextRange)
  // or when masked is true. Only Android non-masked fields need SENTINEL for empty Backspace.
  return Platform.OS === "android" && !masked;
}

/**
 * Direct Screen Typing proxy: keeps an invisible 1x1 native TextInput focused
 * while showing only a 36px utility bar above the soft keyboard.
 */
export function DirectKeyboard({
  theme, state, setState, disabled, resetSeq = 0, onInput, onClose,
}: DirectKeyboardProps) {
  const { t } = useTranslation(messages);
  const c = theme.colors;
  const inputRef = useRef<TextInput>(null);
  const pasteInputRef = useRef<TextInput>(null);
  const onInputRef = useRef(onInput);
  onInputRef.current = onInput;

  const { field, masked } = state;
  const desiredUseSentinel = shouldUseSentinel(masked);

  const queueRef = useRef<DirectInputQueue | null>(null);
  if (!queueRef.current) {
    queueRef.current = createDirectInputQueue(
      (delta) =>
        onInputRef.current({
          kind: "textDelta",
          deleteCount: delta.deleteCount,
          insertText: delta.insertText,
        }),
      { useSentinel: desiredUseSentinel },
    );
  }

  const initialText = desiredUseSentinel ? SENTINEL : "";
  const [buffer, setBuffer] = useState<BufferState>(() => ({ text: initialText, rev: 0 }));
  const bufferTextRef = useRef(initialText);
  const [pasteMode, setPasteMode] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [pasteRevealed, setPasteRevealed] = useState(false);
  const [pasteSending, setPasteSending] = useState(false);
  const pasteModeRef = useRef(false);
  const pasteTextRef = useRef("");
  const pasteSendingRef = useRef(false);
  const pasteSendGenRef = useRef(0);
  const mountedRef = useRef(true);
  const previousField = useRef(field);
  const previousResetSeq = useRef(resetSeq);
  const suppressBlurRef = useRef(false);
  const refocusCleanupRef = useRef<(() => void) | null>(null);

  function updatePasteText(nextText: string) {
    pasteTextRef.current = nextText;
    setPasteText(nextText);
  }

  function clearPasteState() {
    pasteTextRef.current = "";
    pasteModeRef.current = false;
    setPasteText("");
    setPasteRevealed(false);
    setPasteMode(false);
  }

  function setLocalBuffer(nextText: string, bumpRev = false) {
    bufferTextRef.current = nextText;
    setBuffer((prev) => ({
      text: nextText,
      rev: bumpRev ? prev.rev + 1 : prev.rev,
    }));
  }

  function resetBuffer(nextUseSentinel = desiredUseSentinel) {
    queueRef.current?.reset(nextUseSentinel);
    setLocalBuffer(nextUseSentinel ? SENTINEL : "", true);
  }

  // Only reset queue & buffer on explicit action boundaries (tap, nav, tab switch),
  // NEVER when async focusedInput metadata resolves 50-200ms after a tap or Tab.
  useLayoutEffect(() => {
    if (previousResetSeq.current !== resetSeq) {
      previousResetSeq.current = resetSeq;
      pasteSendGenRef.current += 1;
      pasteSendingRef.current = false;
      setPasteSending(false);
      clearPasteState();
      resetBuffer(desiredUseSentinel);
    }
  }, [resetSeq, desiredUseSentinel]);

  // Keep native focus aligned when focusedInput resolves to an editable field,
  // without wiping text the user already started typing.
  useLayoutEffect(() => {
    const fieldChanged = previousField.current !== field;
    previousField.current = field;
    if (fieldChanged && field?.editable && !disabled && !pasteModeRef.current && !inputRef.current?.isFocused?.()) {
      inputRef.current?.focus();
    }
  }, [field, disabled]);

  // Sync sentinel mode when masked changes (no-op on iOS where desiredUseSentinel is always false).
  useLayoutEffect(() => {
    const queue = queueRef.current;
    if (!queue || queue.isUsingSentinel() === desiredUseSentinel) {
      return;
    }
    const nextText = queue.setUseSentinel(desiredUseSentinel);
    if (nextText !== bufferTextRef.current) {
      setLocalBuffer(nextText, true);
    }
  }, [desiredUseSentinel]);

  // Atomically hand focus to the paste TextInput while the hidden proxy stays mounted.
  useLayoutEffect(() => {
    if (pasteMode && !disabled) {
      pasteInputRef.current?.focus();
    }
  }, [pasteMode, disabled]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pasteSendGenRef.current += 1;
      pasteSendingRef.current = false;
      pasteTextRef.current = "";
      pasteModeRef.current = false;
      refocusCleanupRef.current?.();
      queueRef.current?.reset();
    };
  }, []);

  function handleChangeText(rawValue: string) {
    if (disabled) return;
    const queue = queueRef.current!;
    const normalized = queue.update(rawValue);
    bufferTextRef.current = normalized;
    setBuffer((prev) => ({
      text: normalized,
      rev: normalized !== rawValue ? prev.rev + 1 : prev.rev,
    }));
  }

  function handleKeyPress(event: NativeSyntheticEvent<TextInputKeyPressEventData>) {
    if (disabled) return;
    const queue = queueRef.current!;
    if (!queue.isUsingSentinel() && event.nativeEvent.key === "Backspace" && bufferTextRef.current.length === 0) {
      queue.backspace();
    }
  }

  function handleSubmit() {
    if (disabled) return;
    const queue = queueRef.current!;
    const nextUseSentinel = desiredUseSentinel;
    setLocalBuffer(nextUseSentinel ? SENTINEL : "", true);
    void queue.enqueueKey(
      () => onInputRef.current({ kind: "keyPress", key: "Enter" }),
      { cancelOnDeltaFailure: true, nextUseSentinel },
    );
  }

  function handleUtilityKey(key: "Tab" | "Escape" | "Backspace") {
    if (disabled) return;
    const queue = queueRef.current!;
    const nextUseSentinel = key === "Tab" ? false : desiredUseSentinel;
    if (key === "Tab") {
      setState((prev) => ({ ...prev, masked: true }));
    }
    setLocalBuffer(nextUseSentinel ? SENTINEL : "", true);
    void queue.enqueueKey(
      () => onInputRef.current({ kind: "keyPress", key }),
      { cancelOnDeltaFailure: false, nextUseSentinel },
    );
    if (isWeb) {
      refocusCleanupRef.current?.();
      refocusCleanupRef.current = scheduleWebRefocus(() => {
        suppressBlurRef.current = false;
        if (!disabled && !pasteModeRef.current) {
          inputRef.current?.focus();
        }
      });
    }
  }

  function handleEnterPasteMode() {
    if (disabled || pasteSendingRef.current) return;
    refocusCleanupRef.current?.();
    suppressBlurRef.current = false;
    pasteTextRef.current = "";
    setPasteText("");
    setPasteRevealed(false);
    pasteModeRef.current = true;
    setPasteMode(true);
  }

  function handlePasteCancel() {
    clearPasteState();
    if (!disabled) {
      inputRef.current?.focus();
    }
    const queue = queueRef.current!;
    const nextUseSentinel = desiredUseSentinel;
    setLocalBuffer(nextUseSentinel ? SENTINEL : "", true);
    void queue.enqueueKey(
      () => Promise.resolve(true),
      { cancelOnDeltaFailure: false, nextUseSentinel },
    );
  }

  async function handlePasteSend() {
    const text = pasteTextRef.current;
    if (disabled || pasteSendingRef.current || text.length === 0) {
      return;
    }
    const sendGen = ++pasteSendGenRef.current;
    pasteSendingRef.current = true;
    setPasteSending(true);
    clearPasteState();
    inputRef.current?.focus();
    const queue = queueRef.current!;
    const nextUseSentinel = desiredUseSentinel;
    setLocalBuffer(nextUseSentinel ? SENTINEL : "", true);
    try {
      await queue.enqueueKey(
        () => onInputRef.current({ kind: "textDelta", deleteCount: 0, insertText: text }),
        { cancelOnDeltaFailure: false, nextUseSentinel },
      );
    } finally {
      if (pasteSendGenRef.current === sendGen) {
        pasteSendingRef.current = false;
        if (mountedRef.current) {
          setPasteSending(false);
        }
      }
    }
  }

  function handleClose() {
    pasteSendGenRef.current += 1;
    pasteSendingRef.current = false;
    setPasteSending(false);
    clearPasteState();
    resetBuffer(false);
    refocusCleanupRef.current?.();
    pasteInputRef.current?.blur();
    inputRef.current?.blur();
    onClose();
  }

  const canSend = !disabled && !pasteSending && pasteText.length > 0;

  return (
    <View style={{
      height: pasteMode ? 44 : 36,
      paddingHorizontal: 8,
      backgroundColor: c.surface1,
      borderTopWidth: 1,
      borderTopColor: c.border,
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
    }}>
      <View
        pointerEvents="none"
        style={{ position: "absolute", width: 1, height: 1, opacity: 0, left: -100, top: 0 }}
      >
        <TextInput
          ref={inputRef}
          autoFocus={!pasteMode}
          value={buffer.text}
          editable={!disabled}
          onChangeText={handleChangeText}
          onKeyPress={handleKeyPress}
          onSubmitEditing={handleSubmit}
          onBlur={() => {
            if (pasteModeRef.current || shouldSuppressUtilityBlur(isWeb, suppressBlurRef.current)) {
              return;
            }
            resetBuffer(desiredUseSentinel);
          }}
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="off"
          textContentType="none"
          importantForAutofill="no"
          spellCheck={false}
          secureTextEntry={masked}
          keyboardType={masked ? "default" : keyboardTypes[field?.inputType ?? "text"]}
          returnKeyType="go"
          blurOnSubmit={false}
          submitBehavior="submit"
          accessibilityLabel={field?.placeholder || t("typeText")}
          style={{ width: 1, height: 1, opacity: 0, padding: 0, margin: 0 }}
        />
      </View>

      {pasteMode ? (
        <>
          <View style={{
            flex: 1,
            height: 34,
            flexDirection: "row",
            alignItems: "center",
            borderRadius: 8,
            backgroundColor: c.surface2,
            borderWidth: 1,
            borderColor: c.accent,
            paddingLeft: 10,
            paddingRight: masked ? 2 : 10,
          }}>
            <TextInput
              ref={pasteInputRef}
              autoFocus
              placeholder={t("pastePlaceholder")}
              placeholderTextColor={c.foregroundMuted}
              accessibilityLabel={t("pastePlaceholder")}
              value={pasteText}
              editable={!disabled && !pasteSending}
              onChangeText={updatePasteText}
              maxLength={MAX_INSERT_LENGTH}
              autoCapitalize="none"
              autoCorrect={false}
              spellCheck={false}
              secureTextEntry={masked && !pasteRevealed}
              textContentType={masked ? "password" : "none"}
              autoComplete={masked ? "current-password" : "off"}
              returnKeyType="send"
              blurOnSubmit={false}
              submitBehavior="submit"
              onSubmitEditing={() => void handlePasteSend()}
              style={{
                flex: 1,
                height: 32,
                paddingVertical: 0,
                color: c.foreground,
                fontSize: 15,
              }}
            />
            {masked && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t(pasteRevealed ? "hideText" : "showText")}
                disabled={disabled || pasteSending}
                hitSlop={KEY_HIT_SLOP}
                onPress={() => setPasteRevealed((prev) => !prev)}
                style={({ pressed }) => ({
                  width: 30,
                  height: 30,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: disabled || pasteSending ? 0.35 : pressed ? 0.6 : 1,
                })}
              >
                <Icon name={pasteRevealed ? "EyeOff" : "Eye"} size={15} color={c.foregroundMuted} />
              </Pressable>
            )}
          </View>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("send")}
            disabled={!canSend}
            hitSlop={KEY_HIT_SLOP}
            onPress={() => void handlePasteSend()}
            style={({ pressed }) => ({
              height: 34,
              minWidth: 50,
              paddingHorizontal: 10,
              borderRadius: 8,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: c.accent,
              opacity: !canSend ? 0.4 : pressed ? 0.75 : 1,
            })}
          >
            <Text style={{ color: c.accentForeground, fontSize: 13, fontWeight: "600" }}>{t("send")}</Text>
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("cancel")}
            hitSlop={CLOSE_HIT_SLOP}
            onPress={handlePasteCancel}
            style={({ pressed }) => ({
              width: 30,
              height: 34,
              borderRadius: 8,
              alignItems: "center",
              justifyContent: "center",
              opacity: pressed ? 0.6 : 1,
            })}
          >
            <Icon name="X" size={16} color={c.foregroundMuted} />
          </Pressable>
        </>
      ) : (
        <>
          {UTILITY_KEYS.map(([key, label, short]) => (
            <Pressable
              key={key}
              accessibilityRole="button"
              accessibilityLabel={t(label)}
              disabled={disabled}
              hitSlop={KEY_HIT_SLOP}
              onPressIn={() => {
                if (isWeb) {
                  suppressBlurRef.current = true;
                }
              }}
              onPressOut={() => {
                if (!isWeb) {
                  return;
                }
                refocusCleanupRef.current?.();
                refocusCleanupRef.current = scheduleWebRefocus(() => {
                  suppressBlurRef.current = false;
                });
              }}
              onPress={() => handleUtilityKey(key)}
              style={({ pressed }) => ({
                height: 26,
                minWidth: 36,
                paddingHorizontal: 9,
                borderRadius: 7,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: c.surface2,
                borderWidth: 1,
                borderColor: c.border,
                opacity: disabled ? 0.35 : pressed ? 0.6 : 1,
              })}
            >
              <Text style={{ color: c.foreground, fontSize: 12, fontWeight: "600" }}>{short}</Text>
            </Pressable>
          ))}

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("paste")}
            disabled={disabled || pasteSending}
            hitSlop={KEY_HIT_SLOP}
            onPressIn={() => {
              if (isWeb) {
                suppressBlurRef.current = true;
              }
            }}
            onPressOut={() => {
              if (!isWeb) {
                return;
              }
              refocusCleanupRef.current?.();
              refocusCleanupRef.current = scheduleWebRefocus(() => {
                suppressBlurRef.current = false;
              });
            }}
            onPress={handleEnterPasteMode}
            style={({ pressed }) => ({
              height: 26,
              minWidth: 36,
              paddingHorizontal: 9,
              borderRadius: 7,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: c.surface2,
              borderWidth: 1,
              borderColor: c.border,
              opacity: disabled || pasteSending ? 0.35 : pressed ? 0.6 : 1,
            })}
          >
            <Icon name="ClipboardPaste" size={14} color={c.foreground} />
          </Pressable>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("closeKeyboard")}
            hitSlop={CLOSE_HIT_SLOP}
            onPress={handleClose}
            style={({ pressed }) => ({
              flexDirection: "row",
              marginLeft: "auto",
              height: 28,
              paddingHorizontal: 6,
              alignItems: "center",
              gap: 3,
              opacity: pressed ? 0.6 : 1,
            })}
          >
            <Text style={{ color: c.foreground, fontSize: 13, fontWeight: "500" }}>{t("closeKeyboard")}</Text>
            <Icon name="ChevronDown" size={16} color={c.foregroundMuted} />
          </Pressable>
        </>
      )}
    </View>
  );
}
