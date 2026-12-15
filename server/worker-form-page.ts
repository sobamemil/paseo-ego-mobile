// Page-side form inspection, atomic fill, and submit expressions embedded into
// the worker script. Runs inside target pages via CDP Runtime.evaluate.
// Security invariant: inspectForm never returns input values, cookies, tokens,
// or raw HTML. Fill/submit never echo values back out of the page context.

export const pageFormCore = String.raw`
  const EXCLUDED_INPUT_TYPES = new Set([
    "hidden", "checkbox", "radio", "button", "submit", "reset",
    "file", "image", "range", "color",
  ]);
  const LOGIN_HINT_RE = /login|log[\s_-]?in|signin|sign[\s_-]?in|auth|oauth|session|verify|2fa|mfa|passcode|password|passwort|mot\s*de\s*passe|contrase[nñ]a|senha|로그인|인증|비밀번호|ログイン|サインイン|認証|パスワード|登录|登入|验证|驗證|密码|密碼|anmelden|einloggen|connexion|se\s+connecter|iniciar\s*sesi[oó]n|entrar|acceder/i;
  const SIGNUP_HINT_RE = /create[\s_-]?account|sign[\s_-]?up|signup|register|join|회원가입|계정\s*만들기|新規登録|アカウント作成|注册|註冊|创建账户|創建帳戶|registrieren|konto\s*erstellen|inscription|cr[eé]er\s*un\s*compte|registrarse|crear\s*cuenta|criar\s*conta/i;
  const OTP_HINT_RE = /otp|totp|2fa|mfa|verification|passcode|인증코드|인증번호|보안코드|確認コード|認証コード|ワンタイム|验证码|驗證碼|动态码|動態碼|best[aä]tigungscode|code\s*de\s*v[eé]rification|c[oó]digo\s*de\s*verificaci[oó]n|c[oó]digo\s*de\s*verifica[cç][aã]o/i;
  const EMAIL_HINT_RE = /e-?mail|이메일|メール|邮箱|郵箱|电邮|電郵|correo|courriel/i;
  const USERNAME_HINT_RE = /user|login|account|acct|아이디|계정|ユーザー|ユーザ|アカウント|用户名|用戶名|账号|帳號|benutzer|utilisateur|usuario|usu[aá]rio/i;
  const OAUTH_VERB_RE = /(?:continue|sign\s*in|log\s*in|login|signin)\s+(?:with|using)\b|\b(?:sso|passkey|single\s+sign[\s_-]?on)\b|소셜\s*로그인|패스키|(?:구글|카카오|네이버|애플)(?:로|으로)\s*(?:로그인|계속|시작)|(?:google|apple|github|kakao|naver)\s*간편\s*로그인|(?:google|apple|github|microsoft|line|yahoo)\s*で(?:ログイン|サインイン|続行)|使用\s*(?:google|apple|github|wechat|weixin|qq|微信)\s*(?:登录|登入|继续|繼續)|mit\s+(?:google|apple|github|microsoft)\s+anmelden|continuer\s+avec|se\s+connecter\s+avec|iniciar\s+sesi[oó]n\s+con|continuar\s+con|entrar\s+com/i;
  const CAPTCHA_HINT_RE = /captcha|turnstile|recaptcha|hcaptcha/i;
  const TOGGLE_BUTTON_RE = /show|hide|toggle|reveal|clear|비밀번호\s*보기|가리기|パスワードを?(?:表示|非表示)|显示密码|隐藏密码|顯示密碼|隱藏密碼|passwort\s*(?:anzeigen|verbergen)|afficher\s*(?:le\s*)?mot\s*de\s*passe|masquer|mostrar\s*contrase[nñ]a|ocultar|mostrar\s*senha/i;
  const SUBMIT_BUTTON_RE = /sign\s*in|log\s*in|login|signin|continue|next|submit|verify|confirm|로그인|다음|계속|확인|인증|ログイン|サインイン|次へ|認証|確認|登录|登入|下一步|验证|驗證|确认|確認|anmelden|weiter|connexion|suivant|iniciar\s*sesi[oó]n|siguiente|entrar|continuar|avan[cç]ar/i;
  const NUMERIC_PATTERN_RE = /^(?:\^)?(?:\[0-9\]|\\d)(?:\{[0-9,]+\}|[*+])?(?:\$)?$/;
  const MAX_FIELDS = 6;
  const MAX_LABEL_CHARS = 48;
  const MAX_PLACEHOLDER_CHARS = 60;
  const MAX_SUBMIT_CHARS = 32;

  function truncateCodePoints(raw, limit) {
    const text = String(raw || "").replace(/\s+/g, " ").trim();
    if (!text) return "";
    let out = "";
    let count = 0;
    for (const ch of text) {
      if (count >= limit) break;
      out += ch;
      count += 1;
    }
    return out;
  }

  function readAttr(element, name) {
    if (!element) return "";
    if (typeof element.getAttribute === "function") {
      const value = element.getAttribute(name);
      if (value != null) return String(value);
    }
    const prop = element[name];
    return typeof prop === "string" ? prop : "";
  }

  function isSubtreeSkipped(element) {
    if (!element || element.hidden === true) return true;
    const tag = String(element.tagName || "").toUpperCase();
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE") return true;
    if (typeof getComputedStyle === "function") {
      try {
        const style = getComputedStyle(element);
        if (style && style.display === "none") return true;
      } catch {}
    }
    return false;
  }

  function isElementHidden(element) {
    if (!element || element.hidden === true) return true;
    if (typeof getComputedStyle === "function") {
      try {
        const style = getComputedStyle(element);
        if (style && (style.display === "none" || style.visibility === "hidden")) return true;
      } catch {}
    }
    if (typeof element.getBoundingClientRect === "function") {
      try {
        const rect = element.getBoundingClientRect();
        if (rect && (rect.width <= 0 || rect.height <= 0)) return true;
      } catch {}
    }
    return false;
  }

  function findOwningForm(element) {
    if (element && element.form && String(element.form.tagName || "").toUpperCase() === "FORM") {
      return element.form;
    }
    let current = element ? element.parentElement : null;
    while (current) {
      if (String(current.tagName || "").toUpperCase() === "FORM") return current;
      current = current.parentElement;
    }
    return null;
  }

  function readHasValue(element) {
    try {
      return Boolean(element.value);
    } catch {
      return false;
    }
  }

  function isDeepActiveElement(target) {
    let active = typeof document !== "undefined" ? document.activeElement : null;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    return active === target;
  }

  function elementText(element) {
    if (!element) return "";
    const text = typeof element.innerText === "string" && element.innerText.trim()
      ? element.innerText
      : element.textContent;
    return String(text || "").replace(/\s+/g, " ").trim();
  }

  function readSubmitButtonText(element) {
    const tag = String(element.tagName || "").toUpperCase();
    if (tag === "INPUT") {
      const caption = readAttr(element, "value") || (typeof element.value === "string" ? element.value : "");
      return truncateCodePoints(caption, MAX_SUBMIT_CHARS);
    }
    const label = elementText(element) || readAttr(element, "aria-label");
    return truncateCodePoints(label, MAX_SUBMIT_CHARS);
  }

  function extractHeading(formElement) {
    if (!formElement) return "";
    let prev = formElement.previousElementSibling;
    for (let step = 0; prev && step < 4; step += 1) {
      const prevTag = String(prev.tagName || "").toUpperCase();
      if (prevTag === "BR" || prevTag === "HR") {
        prev = prev.previousElementSibling;
        continue;
      }
      if (/^(H[1-4]|B|STRONG|P|DIV|LEGEND)$/.test(prevTag)) {
        const text = truncateCodePoints(elementText(prev), 64);
        if (text) return text;
      }
      break;
    }
    const children = formElement.children || [];
    for (let i = 0; i < children.length && i < 6; i += 1) {
      const child = children[i];
      const tag = String((child && child.tagName) || "").toUpperCase();
      if (/^(H[1-4]|LEGEND|B|STRONG)$/.test(tag)) {
        const text = truncateCodePoints(elementText(child), 64);
        if (text) return text;
      }
    }
    return "";
  }

  function extractFieldLabel(element, labelsByFor) {
    let raw = "";
    const id = String(element.id || "").trim();
    if (id && labelsByFor.has(id)) raw = labelsByFor.get(id);
    if (!raw) {
      let parent = element.parentElement;
      for (let depth = 0; parent && depth < 4; depth += 1) {
        if (String(parent.tagName || "").toUpperCase() === "LABEL") {
          raw = elementText(parent);
          break;
        }
        parent = parent.parentElement;
      }
    }
    if (!raw) {
      const labelledBy = readAttr(element, "aria-labelledby").trim();
      if (labelledBy && typeof document.getElementById === "function") {
        const parts = labelledBy.split(/\s+/).map((refId) => elementText(document.getElementById(refId))).filter(Boolean);
        raw = parts.join(" ");
      }
    }
    if (!raw) raw = readAttr(element, "aria-label");
    if (!raw) {
      let cell = element.parentElement;
      for (let depth = 0; cell && depth < 3; depth += 1) {
        const cellTag = String(cell.tagName || "").toUpperCase();
        if (cellTag === "TD" || cellTag === "TH") {
          const prevCell = cell.previousElementSibling;
          if (prevCell) raw = elementText(prevCell);
          break;
        }
        cell = cell.parentElement;
      }
    }
    if (!raw) raw = readAttr(element, "placeholder");
    if (!raw) raw = (readAttr(element, "name") || id).replace(/[_-]+/g, " ");
    const cleaned = String(raw || "").replace(/\s+/g, " ").trim().replace(/[:*]+$/g, "").trim();
    return truncateCodePoints(cleaned, MAX_LABEL_CHARS);
  }

  function classifyKind(element, label, placeholder, autocomplete) {
    const type = String(element.type || readAttr(element, "type") || "text").toLowerCase();
    const ac = String(autocomplete || "").toLowerCase();
    const name = readAttr(element, "name").toLowerCase();
    const id = String(element.id || "").toLowerCase();
    const hint = [name, id, label, placeholder || ""].join(" ");
    if (type === "password" || ac.includes("password")) return "password";
    if (ac === "one-time-code" || OTP_HINT_RE.test(hint)) return "otp";
    if (type === "search") return "text";
    if (type === "email" || ac === "email") return "email";
    if (ac === "username") return "username";
    const hasEmailHint = EMAIL_HINT_RE.test(hint);
    const hasUsernameHint = USERNAME_HINT_RE.test(hint);
    if (hasEmailHint && !hasUsernameHint) return "email";
    if (hasUsernameHint) return "username";
    if (hasEmailHint) return "email";
    return "text";
  }

  function detectOtpInputMode(element) {
    const type = String(element.type || readAttr(element, "type") || "text").toLowerCase();
    const attrMode = readAttr(element, "inputmode").toLowerCase();
    const pattern = readAttr(element, "pattern").trim();
    if (type === "number" || type === "tel" || attrMode === "numeric" || attrMode === "decimal"
        || NUMERIC_PATTERN_RE.test(pattern)) {
      return "numeric";
    }
    return "text";
  }

  function hashSignature(input) {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < input.length; i += 1) {
      const code = input.charCodeAt(i);
      h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (code + i), 0x85ebca6b) >>> 0;
    }
    return "f1:" + h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
  }

  function selectPrimaryForm() {
    const labelsByFor = new Map();
    const groups = new Map();
    const groupOrder = [];
    let hasOAuthOrCaptcha = false;
    let hasCaptchaChallenge = false;

    function ensureGroup(formElement) {
      const key = formElement || "__detached__";
      let group = groups.get(key);
      if (!group) {
        group = { formEl: formElement || null, inputs: [], buttons: [] };
        groups.set(key, group);
        groupOrder.push(group);
      }
      return group;
    }

    const seen = new Set();
    function walk(root) {
      if (!root) return;
      const children = root.children;
      if (!children) return;
      for (let i = 0; i < children.length; i += 1) {
        const el = children[i];
        if (!el || seen.has(el)) continue;
        seen.add(el);
        if (isSubtreeSkipped(el)) continue;
        const tag = String(el.tagName || "").toUpperCase();

        if (!hasCaptchaChallenge) {
          if (tag === "IFRAME") {
            const iframeHint = [readAttr(el, "src"), readAttr(el, "title"), readAttr(el, "name")].join(" ");
            if (CAPTCHA_HINT_RE.test(iframeHint) && !isElementHidden(el)) {
              hasOAuthOrCaptcha = true;
              hasCaptchaChallenge = true;
            }
          } else {
            const captchaHint = [String(el.id || ""), typeof el.className === "string" ? el.className : ""].join(" ");
            if (readAttr(el, "data-sitekey") || CAPTCHA_HINT_RE.test(captchaHint)) {
              if (!isElementHidden(el)) {
                hasOAuthOrCaptcha = true;
                hasCaptchaChallenge = true;
              }
            }
          }
        }

        if (tag === "LABEL") {
          const forId = String(el.htmlFor || readAttr(el, "for") || "").trim();
          if (forId && !labelsByFor.has(forId)) {
            const text = elementText(el);
            if (text) labelsByFor.set(forId, text);
          }
        } else if (tag === "INPUT") {
          const inputType = String(el.type || readAttr(el, "type") || "text").toLowerCase();
          if (inputType === "submit") {
            if (!el.disabled && !isElementHidden(el)) {
              ensureGroup(findOwningForm(el)).buttons.push(el);
            }
          } else if (!EXCLUDED_INPUT_TYPES.has(inputType) && !el.disabled && !el.readOnly && !isElementHidden(el)) {
            ensureGroup(findOwningForm(el)).inputs.push(el);
          }
        } else if (tag === "BUTTON" || readAttr(el, "role") === "button" || tag === "A") {
          if (!isElementHidden(el)) {
            const actionText = elementText(el) || readAttr(el, "aria-label");
            if (!hasOAuthOrCaptcha && actionText && OAUTH_VERB_RE.test(actionText)) {
              hasOAuthOrCaptcha = true;
            }
            if (tag === "BUTTON" && !el.disabled) {
              ensureGroup(findOwningForm(el)).buttons.push(el);
            }
          }
        }

        if (el.shadowRoot) walk(el.shadowRoot);
        walk(el);
      }
    }

    walk(document.body || document.documentElement || document);

    function pickSubmitButton(group) {
      const explicitSubmits = [];
      const fallbackButtons = [];
      for (const btn of group.buttons) {
        const tag = String(btn.tagName || "").toUpperCase();
        const typeAttr = readAttr(btn, "type").toLowerCase();
        const text = readSubmitButtonText(btn);
        if (text && OAUTH_VERB_RE.test(text)) continue;
        if (text && TOGGLE_BUTTON_RE.test(text) && !SUBMIT_BUTTON_RE.test(text)) continue;
        if (tag === "INPUT" && typeAttr === "submit") {
          explicitSubmits.push(btn);
        } else if (tag === "BUTTON" && (typeAttr === "submit" || (!typeAttr && group.formEl))) {
          explicitSubmits.push(btn);
        } else if (tag === "BUTTON" && typeAttr !== "reset") {
          fallbackButtons.push(btn);
        }
      }
      const labeledSubmit = explicitSubmits.find((btn) => SUBMIT_BUTTON_RE.test(readSubmitButtonText(btn)))
        || explicitSubmits.find((btn) => Boolean(readSubmitButtonText(btn)))
        || explicitSubmits[0];
      if (labeledSubmit) return labeledSubmit;
      const hinted = fallbackButtons.find((btn) => SUBMIT_BUTTON_RE.test(readSubmitButtonText(btn)));
      if (hinted) return hinted;
      if (group.formEl && fallbackButtons.length === 1) return fallbackButtons[0];
      return null;
    }

    const origin = String((typeof location !== "undefined" && location && location.origin) || "");
    const pathname = String((typeof location !== "undefined" && location && location.pathname) || "");
    const pageTitle = String((typeof document !== "undefined" && document && document.title) || "");

    let best = null;
    for (const group of groupOrder) {
      if (group.inputs.length === 0) continue;
      const chosenInputs = group.inputs.slice(0, MAX_FIELDS);
      const submitEl = pickSubmitButton(group);
      const submitLabel = submitEl ? readSubmitButtonText(submitEl) || null : null;
      const heading = extractHeading(group.formEl);
      const fields = chosenInputs.map((el, index) => {
        const placeholderRaw = truncateCodePoints(readAttr(el, "placeholder"), MAX_PLACEHOLDER_CHARS);
        const placeholder = placeholderRaw || null;
        const autocompleteRaw = truncateCodePoints(readAttr(el, "autocomplete"), MAX_LABEL_CHARS);
        const autocomplete = autocompleteRaw || null;
        const extractedLabel = extractFieldLabel(el, labelsByFor);
        const kind = classifyKind(el, extractedLabel, placeholder, autocomplete);
        const field = {
          id: "ego-field-" + index,
          kind,
          label: extractedLabel,
          placeholder,
          autocomplete,
          hasValue: readHasValue(el),
        };
        if (!extractedLabel) {
          field.fallbackKind = kind;
        }
        if (kind === "otp") {
          field.inputMode = detectOtpInputMode(el);
        }
        return field;
      });

      const hasPassword = fields.some((f) => f.kind === "password");
      const hasOtp = fields.some((f) => f.kind === "otp");
      const hasIdentity = fields.some((f) => f.kind === "username" || f.kind === "email");
      const formAction = group.formEl ? readAttr(group.formEl, "action") : "";
      const formId = group.formEl ? String(group.formEl.id || "") : "";
      const contextText = [pathname, pageTitle, heading, submitLabel || "", formAction, formId].join(" ");
      const isAuthForm = hasPassword || hasOtp || (hasIdentity && LOGIN_HINT_RE.test(contextText));

      const ownSignal = [heading, submitLabel || ""].join(" ");
      const isSignup = SIGNUP_HINT_RE.test(ownSignal);
      const isExplicitLogin = !isSignup && LOGIN_HINT_RE.test(ownSignal);
      let score = 0;
      if (isAuthForm) {
        score = 100;
        if (hasOtp) score += 30;
        if (hasPassword) score += 20;
        if (isExplicitLogin) score += 15;
        if (isSignup) score -= 10;
      }

      const sigInput = [
        origin, pathname, isAuthForm ? "1" : "0",
        ...fields.map((f) => f.kind + ":" + (f.label || f.fallbackKind || f.kind).toLowerCase()),
      ].join("\n");

      const candidate = {
        score,
        formEl: group.formEl,
        inputs: chosenInputs,
        submitEl,
        snapshot: {
          signature: hashSignature(sigInput),
          isAuthForm,
          fields,
          submitLabel,
          hasOAuthOrCaptcha,
        },
      };
      if (!best || candidate.score > best.score) {
        best = candidate;
      }
    }
    if (!best && (hasCaptchaChallenge || (hasOAuthOrCaptcha && LOGIN_HINT_RE.test(pathname + " " + pageTitle)))) {
      const sigInput = [origin, pathname, "1", "challenge-wall"].join("\n");
      return {
        score: 100,
        formEl: null,
        inputs: [],
        submitEl: null,
        snapshot: {
          signature: hashSignature(sigInput),
          isAuthForm: true,
          fields: [],
          submitLabel: null,
          hasOAuthOrCaptcha: true,
        },
      };
    }
    return best;
  }
`;

export const formInspectBody = String.raw`
  const primary = selectPrimaryForm();
  return primary ? primary.snapshot : null;
`;

export const formFillBatchBody = String.raw`
  function readValueSafe(el) {
    try { return typeof el.value === "string" ? el.value : ""; } catch { return ""; }
  }
  const initial = selectPrimaryForm();
  if (!initial || !initial.snapshot.isAuthForm || initial.snapshot.signature !== payload.signature) {
    return { ok: false, reason: "form_changed", fallbackIds: [], lastFilledId: null };
  }
  const fallbackIds = [];
  let lastFilledId = null;
  for (const entry of payload.values) {
    if (!entry || typeof entry.value !== "string" || entry.value.length === 0) continue;
    const current = selectPrimaryForm();
    if (!current || !current.snapshot.isAuthForm || current.snapshot.signature !== payload.signature) {
      return { ok: false, reason: "form_changed", fallbackIds: [], lastFilledId: null };
    }
    const index = current.snapshot.fields.findIndex((f) => f.id === entry.id);
    if (index < 0) continue;
    const el = current.inputs[index];
    if (!el) continue;
    lastFilledId = entry.id;
    const preValue = readValueSafe(el);
    if (typeof el.focus === "function") el.focus();
    if (el._valueTracker && typeof el._valueTracker.setValue === "function") {
      el._valueTracker.setValue("");
    }
    const isHtmlInput = typeof HTMLInputElement !== "undefined" && el instanceof HTMLInputElement;
    const descriptor = isHtmlInput
      ? Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")
      : null;
    if (descriptor && typeof descriptor.set === "function") {
      descriptor.set.call(el, entry.value);
    } else {
      el.value = entry.value;
    }
    if (typeof el.dispatchEvent === "function") {
      if (typeof InputEvent === "function") {
        el.dispatchEvent(new InputEvent("input", {
          bubbles: true, composed: true, inputType: "insertText", data: null,
        }));
      } else if (typeof Event === "function") {
        el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      }
      if (typeof Event === "function") {
        el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      }
    }
    const postValue = readValueSafe(el);
    const unchanged = postValue === preValue;
    if (postValue !== entry.value && unchanged && isDeepActiveElement(el)) {
      fallbackIds.push(entry.id);
    }
  }
  return { ok: true, fallbackIds, lastFilledId };
`;

export const formFallbackFocusBody = String.raw`
  const current = selectPrimaryForm();
  if (!current || !current.snapshot.isAuthForm || current.snapshot.signature !== payload.signature) {
    return { ok: false, reason: "form_changed", ready: false };
  }
  const index = current.snapshot.fields.findIndex((f) => f.id === payload.id);
  if (index < 0) return { ok: true, ready: false };
  const el = current.inputs[index];
  if (!el) return { ok: true, ready: false };
  if (typeof el.focus === "function") el.focus();
  if (typeof el.select === "function") el.select();
  return { ok: true, ready: isDeepActiveElement(el) };
`;

export const formSubmitBody = String.raw`
  const primary = selectPrimaryForm();
  if (!primary || !primary.snapshot.isAuthForm || primary.snapshot.signature !== payload.signature) {
    return { submitted: false, reason: "form_changed", method: "none" };
  }
  if (primary.submitEl && !primary.submitEl.disabled && typeof primary.submitEl.click === "function") {
    primary.submitEl.click();
    return { submitted: true, method: "click" };
  }
  if (primary.formEl && typeof primary.formEl.requestSubmit === "function") {
    primary.formEl.requestSubmit();
    return { submitted: true, method: "requestSubmit" };
  }
  if (primary.formEl && typeof primary.formEl.submit === "function") {
    primary.formEl.submit();
    return { submitted: true, method: "submit" };
  }
  const fallbackIndex = payload.lastFieldId
    ? primary.snapshot.fields.findIndex((f) => f.id === payload.lastFieldId)
    : primary.inputs.length - 1;
  const target = primary.inputs[fallbackIndex >= 0 ? fallbackIndex : primary.inputs.length - 1];
  if (target && typeof target.focus === "function") target.focus();
  return { submitted: false, method: "enter" };
`;
