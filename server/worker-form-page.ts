// Page-side form inspection, atomic fill, and submit expressions embedded into
// the worker script. Runs inside target pages via CDP Runtime.evaluate.
// Security invariant: inspectForm never returns input values, cookies, tokens,
// or raw HTML. Fill/submit never echo values back out of the page context.

export const pageFormCore = String.raw`
  const EXCLUDED_INPUT_TYPES = new Set([
    "hidden", "checkbox", "radio", "button", "submit", "reset",
    "file", "image", "range", "color",
  ]);
  const LOGIN_HINT_RE = /(?:^|[^a-z0-9])(?:login|log[\s_-]?in|signin|sign[\s_-]?in|auth|oauth|session|verify|2fa|mfa|passcode|password|passwort|mot\s*de\s*passe|contrase[nñ]a|senha|anmelden|einloggen|connexion|se\s+connecter|iniciar\s*sesi[oó]n|entrar|acceder)(?:$|[^a-z0-9])|로그인|인증|비밀번호|ログイン|サインイン|認証|パスワード|登录|登入|验证|驗證|密码|密碼/i;
  const SIGNUP_HINT_RE = /create[\s_-]?account|sign[\s_-]?up|signup|register|join|회원가입|계정\s*만들기|新規登録|アカウント作成|注册|註冊|创建账户|創建帳戶|registrieren|konto\s*erstellen|inscription|cr[eé]er\s*un\s*compte|registrarse|crear\s*cuenta|criar\s*conta/i;
  const OTP_HINT_RE = /otp|totp|2fa|mfa|verification|passcode|인증코드|인증번호|보안코드|確認コード|認証コード|ワンタイム|验证码|驗證碼|动态码|動態碼|best[aä]tigungscode|code\s*de\s*v[eé]rification|c[oó]digo\s*de\s*verificaci[oó]n|c[oó]digo\s*de\s*verifica[cç][aã]o/i;
  const EMAIL_HINT_RE = /e-?mail|이메일|メール|邮箱|郵箱|电邮|電郵|correo|courriel/i;
  const USERNAME_HINT_RE = /user|login|account|acct|아이디|계정|ユーザー|ユーザ|アカウント|用户名|用戶名|账号|帳號|benutzer|utilisateur|usuario|usu[aá]rio/i;
  const OAUTH_VERB_RE = /(?:continue|sign\s*in|log\s*in|login|signin)\s+(?:with|using|via)\b|\b(?:sso|passkey|single\s+sign[\s_-]?on)\b|소셜\s*로그인|패스키|(?:구글|카카오|네이버|애플)(?:로|으로)?\s*(?:로그인|계속|시작)|(?:google|apple|github|kakao|naver|microsoft)\s*(?:간편\s*)?(?:로그인|계속|시작)|(?:google|apple|github|microsoft|line|yahoo)\s*で(?:ログイン|サインイン|続行)|使用\s*(?:google|apple|github|wechat|weixin|qq|微信)\s*(?:登录|登入|继续|繼續)|mit\s+(?:google|apple|github|microsoft)\s+anmelden|continuer\s+avec|se\s+connecter\s+avec|iniciar\s+sesi[oó]n\s+con|continuar\s+con|entrar\s+com/i;
  const CAPTCHA_HINT_RE = /captcha|turnstile|recaptcha|hcaptcha/i;
  const INTERACTIVE_CAPTCHA_RE = /recaptcha|hcaptcha|turnstile|arkose|funcaptcha|geetest|cf-challenge|cf-chl-widget|g-recaptcha/i;
  const INTERACTIVE_CAPTCHA_RESPONSE_RE = /^(?:cf-turnstile-response|g-recaptcha-response|h-captcha-response|arkose-token|fc-token)$/i;
  const CF_CHL_WIDGET_ID_RE = /^cf-chl-widget-/i;
  const CF_CHL_WIDGET_CLASS_RE = /(?:^|\s)cf-chl-widget-/i;
  const TURNSTILE_WIDGET_HINT_RE = /cf-turnstile|cf-chl-widget/i;
  const CAPTCHA_IFRAME_HOST_RE = /challenges\.cloudflare\.com|arkoselabs/i;
  const CAPTCHA_FIELD_HINT_RE = /captcha|seccode|img[_-]?code|pic[_-]?code|vcode|보안\s*문자|자동\s*입력\s*방지|캡차|인증\s*문자|画像認証|图形验证码|圖形驗證碼/i;
  const CAPTCHA_IMAGE_HINT_RE = /captcha|seccode|vcode|verify[_-]?(?:img|pic|code)|check[_-]?code|security[_-]?code|보안\s*문자|자동\s*입력\s*방지|캡차|인증\s*문자|画像認証|图形验证码|圖形驗證碼/i;
  const CAPTCHA_REFRESH_RE = /refresh|reload|renew|change[_-]?captcha|new[_-]?(?:code|image|captcha)|새로\s*고침|다시\s*받기|다른\s*(?:그림|이미지|문자)|(?:이미지|그림|문자|코드|캡차)\s*변경|画像(?:を)?更新|更新画像|刷新|换一张/i;
  const TOGGLE_BUTTON_RE = /show|hide|toggle|reveal|clear|비밀번호\s*보기|가리기|パスワードを?(?:表示|非表示)|显示密码|隐藏密码|顯示密碼|隱藏密碼|passwort\s*(?:anzeigen|verbergen)|afficher\s*(?:le\s*)?mot\s*de\s*passe|masquer|mostrar\s*contrase[nñ]a|ocultar|mostrar\s*senha/i;
  const SUBMIT_BUTTON_RE = /sign\s*in|log\s*in|login|signin|continue|next|submit|verify|confirm|로그인|다음|계속|확인|인증|ログイン|サインイン|次へ|認証|確認|登录|登入|下一步|验证|驗證|确认|確認|anmelden|weiter|connexion|suivant|iniciar\s*sesi[oó]n|siguiente|entrar|continuar|avan[cç]ar/i;
  const STANDALONE_SUBMIT_TEXT_RE = /^(?:sign\s*in|log\s*in|login|signin|continue|next|submit|verify|confirm|로그인|다음|계속|확인|인증|ログイン|サインイン|次へ|認証|確認|登录|登入|下一步|验证|驗證|确认|確認|anmelden|weiter|connexion|suivant|iniciar\s*sesi[oó]n|siguiente|entrar|continuar|avan[cç]ar)$/i;
  const STANDALONE_LOGIN_VERB_RE = /^(?:sign\s*in|log\s*in|login|signin|로그인|ログイン|サインイン|登录|登入|anmelden|einloggen|connexion|se\s+connecter|iniciar\s*sesi[oó]n|entrar)$/i;
  const NON_SUBMIT_ACTION_RE = /\b(?:forgot|reset|cancel|back|close|help|support|privacy|terms)\b|비밀번호\s*찾기|아이디\s*찾기|취소|뒤로|닫기|도움말/i;
  const LOGOUT_ACTION_RE = /\b(?:log[\s_-]?out|sign[\s_-]?out|disconnect|leave)\b|로그아웃|ログアウト|退出登录|登出|abmelden|d[eé]connexion|cerrar\s*sesi[oó]n|sair/i;
  const SAFE_JS_HREF_RE = /^(?:#|javascript:)/i;
  const CHROME_LANDMARK_TAGS = new Set(["NAV", "HEADER", "FOOTER", "ASIDE"]);
  const CHROME_LANDMARK_ROLES = new Set(["navigation", "banner", "contentinfo", "complementary"]);
  const CHROME_WRAPPER_HINT_RE = /(?:^|[_-])(?:header|gnb|topbar|top[_-]?bar|navbar|sidebar|side[_-]?bar|footer)(?:$|[_-])/i;
  const NON_CHROME_COMPOUND_RE = /(?:login|auth|signin|card|modal|form)[_-](?:header|sidebar|footer)/i;
  const BUTTON_CLASS_RE = /(?:^|[\s_-])(?:btn|button|submit)(?:$|[\s_-])/i;
  const NUMERIC_PATTERN_RE = /^(?:\^)?(?:\[0-9\]|\\d)(?:\{[0-9,]+\}|[*+])?(?:\$)?$/;
  const SUBJECT_FIELD_RE = /\b(?:subject|wr_subject|post[_-]?title|article[_-]?title|board[_-]?title|msg[_-]?title)\b|제목/i;
  const EDITOR_IFRAME_HINT_RE = /editor|wysiwyg|tx_canvas|(?:^|[\W_])se2(?:$|[\W_])|tinymce|ckeditor|quill|prosemirror|summernote|froala|smarteditor/i;
  const COMPOSER_CLASS_RE = /(?:^|\s)(?:note-editable|ProseMirror|ql-editor|ck-editor__editable|se2_inputarea)(?:\s|$)/i;
  const WRITE_ROUTE_RE = /(?:^|\/)(?:write|compose|post\/new|articles?\/new|topics?\/new|edit)(?:\/|$|\.)/i;
  const FRAMEWORK_ATTR_PUNCT_RE = /[\[\]$:./\\]/;
  const OPAQUE_ATTR_NAME_RE = /^(?:(?:field|input|txt|text|inp|val|el|item)[_-]?\d+|.*[0-9]{4,}.*|(?=[a-z0-9]*[0-9])[a-z0-9]{16,})$/i;
  const GENERIC_KIND_ATTR_RE = /^(?:user(?:[\s_-]?(?:name|id))?|login(?:[\s_-]?user(?:[\s_-]?(?:name|id))?)?|acct|account|e-?mail|pass(?:word|wd|code)?|pwd|login[\s_-]?pass(?:word|wd)?|otp|totp|2fa|mfa|code|captcha(?:[\s_-]?(?:text|code|input))?)$/i;
  const SIBLING_LABEL_TAGS = new Set(["LABEL", "SPAN", "P", "B", "STRONG", "DT", "TH", "H4", "H5", "H6", "DIV"]);
  const NON_LABEL_SIBLING_HINT_RE = /(?:^|[\s_-])(?:error|err|alert|status|invalid|warning|warn|hint|help|feedback|message|msg|chip|badge|pill)(?:$|[\s_-])/i;
  const ZERO_CLIP_RE = /^rect\(\s*0(?:px)?\s*,?\s*0(?:px)?\s*,?\s*0(?:px)?\s*,?\s*0(?:px)?\s*\)$/i;
  const ZERO_CLIP_PATH_RE = /^inset\(\s*(?:50|100)%/i;
  const MAX_SIBLING_LABEL_CHARS = 32;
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

  function isZeroClipStyle(style) {
    if (!style) return false;
    if (typeof style.clip === "string" && ZERO_CLIP_RE.test(style.clip.trim())) return true;
    const clipPath = typeof style.clipPath === "string" ? style.clipPath.trim() : "";
    if (clipPath && ZERO_CLIP_PATH_RE.test(clipPath)) return true;
    return false;
  }

  function isElementDisplayNone(element) {
    if (!element || element.hidden === true) return true;
    if (typeof getComputedStyle === "function") {
      try {
        const style = getComputedStyle(element);
        if (style && (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse")) {
          return true;
        }
      } catch {}
    }
    return false;
  }

  function isFarOffscreen(element) {
    if (!element || typeof element.getBoundingClientRect !== "function") return false;
    try {
      const rect = element.getBoundingClientRect();
      if (!rect) return false;
      const scrollX = typeof window !== "undefined" && Number.isFinite(window.scrollX) ? window.scrollX : 0;
      const scrollY = typeof window !== "undefined" && Number.isFinite(window.scrollY) ? window.scrollY : 0;
      return (Number.isFinite(rect.left) && rect.left + scrollX < -500)
        || (Number.isFinite(rect.top) && rect.top + scrollY < -500);
    } catch {
      return false;
    }
  }

  function isNodeVisuallyHidden(element, allowDisplayNone) {
    if (!element || element.hidden === true) return true;
    if (typeof getComputedStyle === "function") {
      try {
        const style = getComputedStyle(element);
        if (style) {
          if (!allowDisplayNone && style.display === "none") return true;
          if (style.visibility === "hidden" || style.visibility === "collapse") return true;
          if (isZeroClipStyle(style)) return true;
          if (!allowDisplayNone && style.opacity !== undefined && style.opacity !== "" && Number(style.opacity) === 0) {
            return true;
          }
        }
      } catch {}
    }
    if (isFarOffscreen(element)) return true;
    return false;
  }

  function hasHiddenAncestor(element) {
    let cur = element ? element.parentElement : null;
    while (cur) {
      const curTag = String(cur.tagName || "").toUpperCase();
      if (curTag === "BODY" || curTag === "HTML") break;
      if (isElementDisplayNone(cur) || isNodeVisuallyHidden(cur, false)) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function isCaptchaResponseHidden(element) {
    return isNodeVisuallyHidden(element, true) || hasHiddenAncestor(element);
  }

  function isCaptchaWidgetHidden(element) {
    return isNodeVisuallyHidden(element, false) || hasHiddenAncestor(element);
  }

  function isLargeComposerRect(element) {
    if (!element || typeof element.getBoundingClientRect !== "function") return false;
    try {
      const rect = element.getBoundingClientRect();
      return Boolean(rect && rect.width >= 200 && rect.height >= 80);
    } catch {
      return false;
    }
  }

  function isSubtreeSkipped(element) {
    if (!element || element.hidden === true) return true;
    const tag = String(element.tagName || "").toUpperCase();
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE") return true;
    if (typeof getComputedStyle === "function") {
      try {
        const style = getComputedStyle(element);
        if (style) {
          if (style.display === "none") return true;
          if (tag !== "INPUT" && style.opacity !== undefined && style.opacity !== "" && Number(style.opacity) === 0) return true;
          if (isZeroClipStyle(style)) return true;
          const ox = style.overflowX || style.overflow;
          const oy = style.overflowY || style.overflow;
          const clipX = ox === "hidden" || ox === "clip";
          const clipY = oy === "hidden" || oy === "clip";
          if ((clipX || clipY) && typeof element.getBoundingClientRect === "function") {
            const rect = element.getBoundingClientRect();
            if (rect && ((clipX && rect.width <= 2) || (clipY && rect.height <= 2))) return true;
          }
        }
      } catch {}
    }
    return false;
  }

  function isInteractiveOpacityOtpInput(element, style, rect) {
    if (String(element.tagName || "").toUpperCase() !== "INPUT") return false;
    const inputType = String(element.type || readAttr(element, "type") || "text").toLowerCase();
    if (inputType === "password") return false;
    if (style && style.pointerEvents === "none") return false;
    if (readAttr(element, "aria-hidden").trim().toLowerCase() === "true") return false;
    if (readAttr(element, "tabindex").trim() === "-1") return false;
    if (!rect || rect.width < 40 || rect.height < 20) return false;
    const ac = readAttr(element, "autocomplete").trim().toLowerCase();
    const hint = [readAttr(element, "name"), String(element.id || ""), readAttr(element, "aria-label")].join(" ");
    return ac === "one-time-code" || OTP_HINT_RE.test(hint);
  }

  function isElementHidden(element) {
    if (!element || element.hidden === true) return true;
    const ariaHidden = readAttr(element, "aria-hidden").trim().toLowerCase();
    const tabIndex = readAttr(element, "tabindex").trim();
    if (ariaHidden === "true" && tabIndex === "-1") return true;
    let rect = null;
    if (typeof element.getBoundingClientRect === "function") {
      try {
        rect = element.getBoundingClientRect();
        if (rect) {
          if (rect.width <= 2 || rect.height <= 2) return true;
          const scrollX = typeof window !== "undefined" && Number.isFinite(window.scrollX) ? window.scrollX : 0;
          const scrollY = typeof window !== "undefined" && Number.isFinite(window.scrollY) ? window.scrollY : 0;
          if ((Number.isFinite(rect.left) && rect.left + scrollX < -500)
              || (Number.isFinite(rect.top) && rect.top + scrollY < -500)) {
            return true;
          }
        }
      } catch {}
    }
    if (typeof getComputedStyle === "function") {
      try {
        const style = getComputedStyle(element);
        if (style) {
          if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return true;
          if (isZeroClipStyle(style)) return true;
          if (style.opacity !== undefined && style.opacity !== "" && Number(style.opacity) === 0) {
            if (!isInteractiveOpacityOtpInput(element, style, rect)) return true;
          }
        }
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

  function getDeepActiveElement() {
    let active = typeof document !== "undefined" ? document.activeElement : null;
    while (active && active.shadowRoot && active.shadowRoot.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    return active;
  }

  function isDeepActiveElement(target) {
    return getDeepActiveElement() === target;
  }

  function getParentAcrossShadow(node) {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    if (node.parentNode && node.parentNode.host) return node.parentNode.host;
    return null;
  }

  function elementText(element) {
    if (!element) return "";
    const text = typeof element.innerText === "string" && element.innerText.trim()
      ? element.innerText
      : element.textContent;
    return String(text || "").replace(/\s+/g, " ").trim();
  }

  function isDisabledControl(element) {
    return Boolean(element && (element.disabled || readAttr(element, "aria-disabled").toLowerCase() === "true"));
  }

  function hasExplicitClickHandler(element) {
    return Boolean(element && (readAttr(element, "onclick").trim() || typeof element.onclick === "function"));
  }

  function isSafeJsAnchor(element) {
    if (!element) return false;
    const target = readAttr(element, "target").trim().toLowerCase();
    if (target && target !== "_self") return false;
    const href = readAttr(element, "href").trim();
    if (href && !SAFE_JS_HREF_RE.test(href)) return false;
    return true;
  }

  function isInsideUnsafeAnchor(element) {
    let cur = element;
    while (cur) {
      const tag = String(cur.tagName || "").toUpperCase();
      if (tag === "BODY" || tag === "HTML") return false;
      if (tag === "A" && !isSafeJsAnchor(cur)) return true;
      cur = getParentAcrossShadow(cur);
    }
    return false;
  }

  function isInsideModalDialog(element) {
    let cur = element;
    while (cur) {
      const tag = String(cur.tagName || "").toUpperCase();
      if (tag === "BODY" || tag === "HTML") return false;
      if (tag === "DIALOG") return true;
      const role = readAttr(cur, "role").trim().toLowerCase();
      if (role === "dialog" || role === "alertdialog") return true;
      if (readAttr(cur, "aria-modal").trim().toLowerCase() === "true") return true;
      cur = getParentAcrossShadow(cur);
    }
    return false;
  }

  function isInsideChromeLandmark(element, stopAt, includeWrappers) {
    let cur = element;
    while (cur) {
      if (stopAt && cur === stopAt) return false;
      const tag = String(cur.tagName || "").toUpperCase();
      if (tag === "BODY" || tag === "HTML") return false;
      if (CHROME_LANDMARK_TAGS.has(tag)) return true;
      const role = readAttr(cur, "role").trim().toLowerCase();
      if (role && CHROME_LANDMARK_ROLES.has(role)) return true;
      if (includeWrappers) {
        const tokens = [String(cur.id || ""), typeof cur.className === "string" ? cur.className : ""]
          .join(" ")
          .split(/\s+/);
        for (const token of tokens) {
          if (!token || NON_CHROME_COMPOUND_RE.test(token)) continue;
          if (CHROME_WRAPPER_HINT_RE.test(token)) return true;
        }
      }
      cur = getParentAcrossShadow(cur);
    }
    return false;
  }

  function hasUnsafeFormActionOrTarget(element) {
    if (!element) return false;
    const formTarget = readAttr(element, "formtarget").trim().toLowerCase();
    if (formTarget && formTarget !== "_self") return true;
    const formAction = readAttr(element, "formaction").trim();
    if (formAction) {
      if (typeof location === "undefined" || !location || !location.href || !location.origin || location.origin === "null") {
        return true;
      }
      try {
        const resolved = new URL(formAction, location.href);
        if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return true;
        if (resolved.origin !== location.origin) return true;
      } catch {
        return true;
      }
    }
    return false;
  }

  function hasInteractiveDescendant(element) {
    if (!element) return false;
    const stack = [];
    if (element.children) {
      for (let i = 0; i < element.children.length; i += 1) stack.push(element.children[i]);
    }
    if (element.shadowRoot && element.shadowRoot.children) {
      for (let i = 0; i < element.shadowRoot.children.length; i += 1) stack.push(element.shadowRoot.children[i]);
    }
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || isSubtreeSkipped(node)) continue;
      const tag = String(node.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || tag === "BUTTON" || tag === "FORM" || tag === "A") {
        return true;
      }
      if (node.children) {
        for (let i = 0; i < node.children.length; i += 1) stack.push(node.children[i]);
      }
      if (node.shadowRoot && node.shadowRoot.children) {
        for (let i = 0; i < node.shadowRoot.children.length; i += 1) stack.push(node.shadowRoot.children[i]);
      }
    }
    return false;
  }

  function isDescendantOf(node, ancestor) {
    let cur = node ? node.parentElement : null;
    while (cur) {
      if (cur === ancestor) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function readRawSubmitButtonText(element) {
    const tag = String(element.tagName || "").toUpperCase();
    if (tag === "INPUT") {
      const caption = readAttr(element, "value") || (typeof element.value === "string" ? element.value : "");
      return String(caption || "").replace(/\s+/g, " ").trim();
    }
    const label = elementText(element) || readAttr(element, "aria-label") || readAttr(element, "title");
    return String(label || "").replace(/\s+/g, " ").trim();
  }

  function readSubmitButtonText(element) {
    return truncateCodePoints(readRawSubmitButtonText(element), MAX_SUBMIT_CHARS);
  }

  function readAllActionText(element) {
    return [
      readRawSubmitButtonText(element),
      readAttr(element, "aria-label"),
      readAttr(element, "title"),
      readAttr(element, "alt"),
    ].join(" ").replace(/\s+/g, " ").trim();
  }

  function classifyCustomSubmitPriority(element, owningForm) {
    if (!element || isDisabledControl(element) || isElementHidden(element)) return 0;
    if (isInsideChromeLandmark(element, owningForm) || isInsideUnsafeAnchor(element)) return 0;
    if (hasUnsafeFormActionOrTarget(element)) return 0;
    const tag = String(element.tagName || "").toUpperCase();
    const role = readAttr(element, "role").toLowerCase();
    const inputType = tag === "INPUT" ? String(element.type || readAttr(element, "type") || "text").toLowerCase() : "";
    let priority = 0;
    if (tag === "A") {
      if (isSafeJsAnchor(element) && (hasExplicitClickHandler(element) || role === "button")) {
        priority = 2;
      }
    } else if (tag === "INPUT" && inputType === "button") {
      priority = 2;
    } else if (role === "button" && tag !== "BUTTON") {
      priority = 2;
    } else if (tag === "DIV" || tag === "SPAN") {
      if (hasExplicitClickHandler(element)) {
        priority = 2;
      } else if (BUTTON_CLASS_RE.test(typeof element.className === "string" ? element.className : "")) {
        priority = 1;
      }
    }
    if (priority === 0) return 0;
    if (hasInteractiveDescendant(element)) return 0;
    const rawText = readRawSubmitButtonText(element);
    if (!rawText || [...rawText].length > MAX_SUBMIT_CHARS) return 0;
    if (!SUBMIT_BUTTON_RE.test(rawText)) return 0;
    const allActionText = readAllActionText(element);
    if (
      OAUTH_VERB_RE.test(allActionText)
      || SIGNUP_HINT_RE.test(allActionText)
      || NON_SUBMIT_ACTION_RE.test(allActionText)
      || LOGOUT_ACTION_RE.test(allActionText)
      || TOGGLE_BUTTON_RE.test(allActionText)
    ) {
      return 0;
    }
    return priority;
  }

  function readImageSrcPath(element) {
    const raw = readAttr(element, "src") || (typeof element.src === "string" ? element.src : "");
    if (!raw || raw.startsWith("data:")) return "";
    const noHash = raw.split("#")[0];
    return noHash.split("?")[0];
  }

  function readCaptchaImageBox(element) {
    if (!element || typeof element.getBoundingClientRect !== "function") return null;
    try {
      const rect = element.getBoundingClientRect();
      if (!rect || !Number.isFinite(rect.width) || !Number.isFinite(rect.height)) return null;
      if (!Number.isFinite(rect.left) || !Number.isFinite(rect.top)) return null;
      if (rect.width < 32 || rect.width > 600 || rect.height < 16 || rect.height > 240) return null;
      const scrollX = typeof window !== "undefined" && Number.isFinite(window.scrollX) ? window.scrollX : 0;
      const scrollY = typeof window !== "undefined" && Number.isFinite(window.scrollY) ? window.scrollY : 0;
      const absX = rect.left + scrollX;
      const absY = rect.top + scrollY;
      if (absX < -16 || absY < -16) return null;
      const docEl = typeof document !== "undefined" ? document.documentElement : null;
      const docWidth = docEl && Number.isFinite(docEl.scrollWidth) ? docEl.scrollWidth : 0;
      const docHeight = docEl && Number.isFinite(docEl.scrollHeight) ? docEl.scrollHeight : 0;
      const maxX = Math.min(16384, Math.max(4096, docWidth));
      const maxY = Math.min(32768, Math.max(16384, docHeight));
      if (absX >= maxX || absY >= maxY) return null;
      const visibleWidth = rect.width - Math.max(0, -absX);
      const visibleHeight = rect.height - Math.max(0, -absY);
      if (visibleWidth < 32 || visibleHeight < 16) return null;
      return {
        x: Math.max(0, Math.floor(absX)),
        y: Math.max(0, Math.floor(absY)),
        width: Math.min(600, Math.max(32, Math.ceil(visibleWidth))),
        height: Math.min(240, Math.max(16, Math.ceil(visibleHeight))),
      };
    } catch {
      return null;
    }
  }

  function readCaptchaElementHint(element) {
    return [
      String(element.id || ""),
      typeof element.className === "string" ? element.className : "",
      readAttr(element, "alt"),
      readAttr(element, "title"),
      readAttr(element, "aria-label"),
      readImageSrcPath(element),
    ].join(" ");
  }

  function isCaptchaImageElement(element, includeLoading) {
    if (!element || isElementHidden(element)) return false;
    const tag = String(element.tagName || "").toUpperCase();
    if (tag !== "IMG" && tag !== "CANVAS") return false;
    if (tag === "IMG" && !includeLoading) {
      if (element.complete === false) return false;
      if (typeof element.naturalWidth === "number" && element.naturalWidth === 0) return false;
    }
    const box = readCaptchaImageBox(element);
    if (!box) return false;
    const ownHint = readCaptchaElementHint(element);
    if (CAPTCHA_REFRESH_RE.test(ownHint) && (box.width < 48 || box.height < 48)) return false;
    const parent = element.parentElement;
    const parentHint = parent
      ? [String(parent.id || ""), typeof parent.className === "string" ? parent.className : ""].join(" ")
      : "";
    return CAPTCHA_IMAGE_HINT_RE.test(ownHint + " " + parentHint);
  }

  function isBlockedRefreshAction(labelText) {
    return Boolean(labelText) && (
      SUBMIT_BUTTON_RE.test(labelText)
      || OAUTH_VERB_RE.test(labelText)
      || TOGGLE_BUTTON_RE.test(labelText)
      || NON_SUBMIT_ACTION_RE.test(labelText)
      || SIGNUP_HINT_RE.test(labelText)
      || LOGOUT_ACTION_RE.test(labelText)
    );
  }

  function isCaptchaRefreshCandidate(element, owningForm) {
    if (!element || isDisabledControl(element) || isElementHidden(element)) return false;
    if (isInsideChromeLandmark(element, owningForm) || isInsideUnsafeAnchor(element)) return false;
    if (hasUnsafeFormActionOrTarget(element)) return false;
    const tag = String(element.tagName || "").toUpperCase();
    const role = readAttr(element, "role").toLowerCase();
    if (tag === "INPUT") {
      const inputType = String(element.type || readAttr(element, "type") || "text").toLowerCase();
      if (inputType !== "button") return false;
    } else if (tag === "BUTTON") {
      const btnType = readAttr(element, "type").toLowerCase();
      if (btnType === "submit" || btnType === "reset") return false;
      if (!btnType && (owningForm || readAttr(element, "form"))) return false;
    } else if (tag === "A") {
      if (!isSafeJsAnchor(element) || (!hasExplicitClickHandler(element) && role !== "button")) return false;
    } else if (tag !== "DIV" && tag !== "SPAN" && tag !== "IMG") {
      return false;
    }
    const clickable = tag === "BUTTON" || tag === "A" || tag === "INPUT"
      || role === "button" || hasExplicitClickHandler(element);
    if (!clickable || hasInteractiveDescendant(element)) return false;
    const rawText = readRawSubmitButtonText(element);
    if (rawText && [...rawText].length > MAX_SUBMIT_CHARS) return false;
    const labelText = readAllActionText(element);
    if (isBlockedRefreshAction(labelText)) return false;
    const hint = [
      String(element.id || ""),
      typeof element.className === "string" ? element.className : "",
      readAttr(element, "title"),
      readAttr(element, "aria-label"),
      readAttr(element, "alt"),
      readAttr(element, "onclick"),
      rawText,
    ].join(" ");
    return CAPTCHA_REFRESH_RE.test(hint);
  }

  function sharesNearbyContainer(elA, elB, maxHops) {
    if (!elA || !elB) return false;
    const ancestors = new Set();
    let curA = elA.parentElement;
    for (let depth = 0; curA && depth < maxHops; depth += 1) {
      const tag = String(curA.tagName || "").toUpperCase();
      if (tag === "BODY" || tag === "HTML") break;
      ancestors.add(curA);
      curA = curA.parentElement;
    }
    let curB = elB.parentElement;
    for (let depth = 0; curB && depth < maxHops; depth += 1) {
      if (ancestors.has(curB)) return true;
      const tag = String(curB.tagName || "").toUpperCase();
      if (tag === "BODY" || tag === "HTML") break;
      curB = curB.parentElement;
    }
    return false;
  }

  function hasExplicitCaptchaRefreshHint(el) {
    const hint = [
      String(el.id || ""),
      typeof el.className === "string" ? el.className : "",
      readAttr(el, "onclick"),
      readAttr(el, "aria-label"),
      readAttr(el, "title"),
    ].join(" ");
    return CAPTCHA_HINT_RE.test(hint);
  }

  function pickCaptchaRefreshControl(group, captchaEl) {
    if (group.captchaRefreshControls && group.captchaRefreshControls.length > 0) {
      const all = group.captchaRefreshControls;
      const explicitPool = all.filter((el) => (
        hasExplicitCaptchaRefreshHint(el)
        && (Boolean(group.formEl) || sharesNearbyContainer(el, captchaEl, 3))
      ));
      if (explicitPool.length > 0) {
        const explicitLeaf = explicitPool.find(
          (el) => !explicitPool.some((other) => other !== el && isDescendantOf(other, el)),
        );
        if (explicitLeaf) return explicitLeaf;
      }
      const leaves = all.filter(
        (el) => !all.some((other) => other !== el && isDescendantOf(other, el)),
      );
      const nearby = leaves.find((el) => sharesNearbyContainer(el, captchaEl, 2));
      if (nearby) return nearby;
    }
    if (
      !isDisabledControl(captchaEl)
      && !isInsideChromeLandmark(captchaEl, group.formEl)
      && !isInsideUnsafeAnchor(captchaEl)
      && (hasExplicitClickHandler(captchaEl) || readAttr(captchaEl, "role").toLowerCase() === "button")
    ) {
      return captchaEl;
    }
    const parent = captchaEl.parentElement;
    if (
      parent
      && !isDisabledControl(parent)
      && !isElementHidden(parent)
      && !isInsideChromeLandmark(parent, group.formEl)
      && !isInsideUnsafeAnchor(parent)
      && !hasUnsafeFormActionOrTarget(parent)
      && !isBlockedRefreshAction(readAllActionText(parent))
    ) {
      const parentTag = String(parent.tagName || "").toUpperCase();
      if (parentTag === "BUTTON") {
        const btnType = readAttr(parent, "type").toLowerCase();
        if (btnType === "button" || (!btnType && !findOwningForm(parent) && !readAttr(parent, "form"))) {
          return parent;
        }
      } else if (parentTag === "A" && isSafeJsAnchor(parent) && hasExplicitClickHandler(parent)) {
        return parent;
      }
    }
    return null;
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

  function extractSiblingLabelText(element) {
    const candidates = [element];
    const parent = element.parentElement;
    if (parent) {
      const pTag = String(parent.tagName || "").toUpperCase();
      if ((pTag === "DIV" || pTag === "SPAN" || pTag === "P") && (parent.children || []).length <= 2) {
        candidates.push(parent);
      }
    }
    for (const node of candidates) {
      const prev = node.previousElementSibling;
      if (!prev || isElementHidden(prev)) continue;
      const prevTag = String(prev.tagName || "").toUpperCase();
      if (!SIBLING_LABEL_TAGS.has(prevTag)) continue;
      const prevRole = readAttr(prev, "role").trim().toLowerCase();
      if (prevRole === "alert" || prevRole === "status" || readAttr(prev, "aria-live").trim()) continue;
      const prevHint = [String(prev.id || ""), typeof prev.className === "string" ? prev.className : ""].join(" ");
      if (NON_LABEL_SIBLING_HINT_RE.test(prevHint)) continue;
      if (hasInteractiveDescendant(prev)) continue;
      const text = elementText(prev);
      if (!text || [...text].length > MAX_SIBLING_LABEL_CHARS || text.includes("@")) continue;
      if (
        TOGGLE_BUTTON_RE.test(text)
        || STANDALONE_SUBMIT_TEXT_RE.test(text)
        || OAUTH_VERB_RE.test(text)
        || NON_SUBMIT_ACTION_RE.test(text)
        || SIGNUP_HINT_RE.test(text)
        || LOGOUT_ACTION_RE.test(text)
      ) {
        continue;
      }
      return text;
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
        if (cellTag === "TD" || cellTag === "TH" || cellTag === "DD") {
          const prevCell = cell.previousElementSibling;
          if (prevCell && !isElementHidden(prevCell)) {
            const prevCellTag = String(prevCell.tagName || "").toUpperCase();
            if (cellTag !== "DD" || prevCellTag === "DT") {
              raw = elementText(prevCell);
            }
          }
          break;
        }
        cell = cell.parentElement;
      }
    }
    if (!raw) raw = readAttr(element, "placeholder");
    if (!raw) raw = readAttr(element, "title");
    if (!raw) raw = extractSiblingLabelText(element);
    const cleaned = String(raw || "").replace(/\s+/g, " ").trim().replace(/[:*]+$/g, "").trim();
    return truncateCodePoints(cleaned, MAX_LABEL_CHARS);
  }

  function extractAttributeLabelFallback(element, kind) {
    const candidates = [readAttr(element, "name").trim(), String(element.id || "").trim()];
    for (const rawAttr of candidates) {
      if (!rawAttr || FRAMEWORK_ATTR_PUNCT_RE.test(rawAttr) || OPAQUE_ATTR_NAME_RE.test(rawAttr)) continue;
      const spaced = rawAttr.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
      if (!spaced) continue;
      if (kind !== "text" && GENERIC_KIND_ATTR_RE.test(spaced)) return "";
      return truncateCodePoints(spaced, MAX_LABEL_CHARS);
    }
    return "";
  }

  function classifyKind(element, label, placeholder, autocomplete) {
    const type = String(element.type || readAttr(element, "type") || "text").toLowerCase();
    const ac = String(autocomplete || "").toLowerCase();
    const name = readAttr(element, "name").toLowerCase();
    const id = String(element.id || "").toLowerCase();
    const title = readAttr(element, "title");
    const hint = [name, id, label, placeholder || "", title].join(" ");
    if (type === "password" || ac.includes("password")) return "password";
    if (CAPTCHA_FIELD_HINT_RE.test(hint)) return "captcha";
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

  function selectPrimaryForm(options) {
    const includeLoadingCaptcha = Boolean(options && options.includeLoadingCaptcha);
    const labelsByFor = new Map();
    const groups = new Map();
    const groupOrder = [];
    let hasOAuth = false;
    let hasInteractiveCaptcha = false;
    let hasGenericCaptchaWidget = false;
    let hasStandalonePrimaryEditor = false;

    function ensureGroup(formElement) {
      const key = formElement || "__detached__";
      let group = groups.get(key);
      if (!group) {
        group = {
          formEl: formElement || null,
          inputs: [],
          buttons: [],
          customButtons: [],
          captchaImages: [],
          captchaRefreshControls: [],
          composerNodes: [],
        };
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
        const tag = String(el.tagName || "").toUpperCase();
        if (tag === "LABEL" && !el.hidden) {
          let labelHidden = false;
          if (typeof getComputedStyle === "function") {
            try {
              const labelStyle = getComputedStyle(el);
              if (labelStyle && labelStyle.display === "none") labelHidden = true;
            } catch {}
          }
          if (!labelHidden) {
            const forId = String(el.htmlFor || readAttr(el, "for") || "").trim();
            if (forId && !labelsByFor.has(forId)) {
              const text = elementText(el);
              if (text) labelsByFor.set(forId, text);
            }
          }
        }
        if (!hasInteractiveCaptcha && (tag === "INPUT" || tag === "TEXTAREA")) {
          const respName = readAttr(el, "name").trim();
          const respId = String(el.id || "").trim();
          const respClass = typeof el.className === "string" ? el.className.trim() : "";
          if (
            (
              INTERACTIVE_CAPTCHA_RESPONSE_RE.test(respName)
              || INTERACTIVE_CAPTCHA_RESPONSE_RE.test(respId)
              || CF_CHL_WIDGET_ID_RE.test(respId)
              || CF_CHL_WIDGET_CLASS_RE.test(respClass)
            )
            && !isCaptchaResponseHidden(el)
          ) {
            hasInteractiveCaptcha = true;
          }
        }
        if (
          !hasInteractiveCaptcha
          && tag !== "SCRIPT" && tag !== "STYLE" && tag !== "NOSCRIPT" && tag !== "TEMPLATE"
          && !isCaptchaWidgetHidden(el)
        ) {
          const widgetHint = [
            String(el.id || ""),
            typeof el.className === "string" ? el.className : "",
            readAttr(el, "name"),
          ].join(" ");
          if (readAttr(el, "data-sitekey") || TURNSTILE_WIDGET_HINT_RE.test(widgetHint)) {
            hasInteractiveCaptcha = true;
          }
        }
        if (isSubtreeSkipped(el)) continue;

        if (tag === "IFRAME") {
          const iframeHint = [
            readAttr(el, "src"),
            readAttr(el, "title"),
            readAttr(el, "name"),
            String(el.id || ""),
            typeof el.className === "string" ? el.className : "",
          ].join(" ");
          const isCaptchaIframe = CAPTCHA_HINT_RE.test(iframeHint)
            || INTERACTIVE_CAPTCHA_RE.test(iframeHint)
            || CAPTCHA_IFRAME_HOST_RE.test(iframeHint);
          if (!isElementHidden(el)) {
            if (isCaptchaIframe) {
              hasInteractiveCaptcha = true;
            } else {
              const ownerForm = findOwningForm(el);
              let isEditableIframe = false;
              try {
                const doc = el.contentDocument;
                isEditableIframe = Boolean(
                  doc && (doc.designMode === "on" || (doc.body && doc.body.isContentEditable === true)),
                );
              } catch {}
              if (EDITOR_IFRAME_HINT_RE.test(iframeHint) || isEditableIframe) {
                ensureGroup(ownerForm).composerNodes.push(el);
                if (!isInsideChromeLandmark(el, null, true)) {
                  hasStandalonePrimaryEditor = true;
                }
              }
            }
          }
        } else if (!hasInteractiveCaptcha) {
          const captchaHint = [
            String(el.id || ""),
            typeof el.className === "string" ? el.className : "",
            readAttr(el, "name"),
          ].join(" ");
          if (INTERACTIVE_CAPTCHA_RE.test(captchaHint)) {
            if (!isElementHidden(el) && !hasHiddenAncestor(el)) {
              hasInteractiveCaptcha = true;
            }
          } else if (!hasGenericCaptchaWidget && CAPTCHA_HINT_RE.test(captchaHint) && !isElementHidden(el) && !hasHiddenAncestor(el)) {
            hasGenericCaptchaWidget = true;
          }
        }

        if (tag === "TEXTAREA") {
          const taName = readAttr(el, "name").trim();
          if (!el.disabled && !el.readOnly && !INTERACTIVE_CAPTCHA_RESPONSE_RE.test(taName) && !isElementHidden(el)) {
            ensureGroup(findOwningForm(el)).composerNodes.push(el);
            if (isLargeComposerRect(el) && !isInsideChromeLandmark(el, null, true)) {
              hasStandalonePrimaryEditor = true;
            }
          }
        } else if (tag !== "BODY" && tag !== "HTML") {
          const ceAttr = readAttr(el, "contenteditable").trim().toLowerCase();
          const hasContentEditable = el.isContentEditable === true
            || ceAttr === "true"
            || ceAttr === "plaintext-only"
            || (typeof el.hasAttribute === "function" && el.hasAttribute("contenteditable") && ceAttr === "");
          const elClassName = typeof el.className === "string" ? el.className : "";
          const hasComposerClass = Boolean(elClassName && COMPOSER_CLASS_RE.test(elClassName));
          if ((hasContentEditable || hasComposerClass) && !isElementHidden(el)) {
            ensureGroup(findOwningForm(el)).composerNodes.push(el);
            if ((hasComposerClass || isLargeComposerRect(el)) && !isInsideChromeLandmark(el, null, true)) {
              hasStandalonePrimaryEditor = true;
            }
          }
        }

        if (tag === "IMG" || tag === "CANVAS") {
          const ownerForm = findOwningForm(el);
          if (isCaptchaImageElement(el, includeLoadingCaptcha)) {
            ensureGroup(ownerForm).captchaImages.push(el);
          } else if (tag === "IMG" && isCaptchaRefreshCandidate(el, ownerForm)) {
            ensureGroup(ownerForm).captchaRefreshControls.push(el);
          }
        } else if (tag === "INPUT") {
          const inputType = String(el.type || readAttr(el, "type") || "text").toLowerCase();
          if (inputType === "submit") {
            if (!isDisabledControl(el) && !isElementHidden(el)) {
              ensureGroup(findOwningForm(el)).buttons.push(el);
            }
          } else if (inputType === "button") {
            const ownerForm = findOwningForm(el);
            if (isCaptchaRefreshCandidate(el, ownerForm)) {
              ensureGroup(ownerForm).captchaRefreshControls.push(el);
            } else {
              const customPriority = classifyCustomSubmitPriority(el, ownerForm);
              if (customPriority > 0) {
                ensureGroup(ownerForm).customButtons.push({ el, priority: customPriority });
              }
            }
          } else if (!EXCLUDED_INPUT_TYPES.has(inputType) && !el.disabled && !el.readOnly && !isElementHidden(el)) {
            ensureGroup(findOwningForm(el)).inputs.push(el);
          }
        } else if (tag !== "LABEL" && (tag === "BUTTON" || readAttr(el, "role").toLowerCase() === "button" || tag === "A" || tag === "DIV" || tag === "SPAN")) {
          if (!isElementHidden(el)) {
            const role = readAttr(el, "role").toLowerCase();
            const isActionCandidate = tag === "BUTTON" || role === "button" || tag === "A" || hasExplicitClickHandler(el);
            if (isActionCandidate) {
              const actionText = elementText(el) || readAttr(el, "aria-label");
              if (!hasOAuth && actionText && [...actionText].length <= 80 && OAUTH_VERB_RE.test(actionText)) {
                hasOAuth = true;
              }
            }
            const ownerForm = findOwningForm(el);
            if (isCaptchaRefreshCandidate(el, ownerForm)) {
              ensureGroup(ownerForm).captchaRefreshControls.push(el);
            } else if (tag === "BUTTON" && !isDisabledControl(el)) {
              ensureGroup(ownerForm).buttons.push(el);
            } else if (tag !== "BUTTON") {
              const customPriority = classifyCustomSubmitPriority(el, ownerForm);
              if (customPriority > 0) {
                ensureGroup(ownerForm).customButtons.push({ el, priority: customPriority });
              }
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
      const signupExplicitSubmits = [];
      const fallbackButtons = [];
      for (const btn of group.buttons) {
        if (isInsideChromeLandmark(btn, group.formEl) || isInsideUnsafeAnchor(btn)) continue;
        if (hasUnsafeFormActionOrTarget(btn)) continue;
        const tag = String(btn.tagName || "").toUpperCase();
        const typeAttr = readAttr(btn, "type").toLowerCase();
        const allActionText = readAllActionText(btn);
        if (allActionText && OAUTH_VERB_RE.test(allActionText)) continue;
        if (allActionText && LOGOUT_ACTION_RE.test(allActionText)) continue;
        if (allActionText && NON_SUBMIT_ACTION_RE.test(allActionText)) continue;
        if (allActionText && TOGGLE_BUTTON_RE.test(allActionText) && !SUBMIT_BUTTON_RE.test(readRawSubmitButtonText(btn))) continue;
        if (tag === "INPUT" && typeAttr === "submit") {
          if (allActionText && SIGNUP_HINT_RE.test(allActionText)) signupExplicitSubmits.push(btn);
          else explicitSubmits.push(btn);
        } else if (tag === "BUTTON" && (typeAttr === "submit" || (!typeAttr && group.formEl))) {
          if (allActionText && SIGNUP_HINT_RE.test(allActionText)) signupExplicitSubmits.push(btn);
          else explicitSubmits.push(btn);
        } else if (tag === "BUTTON" && typeAttr !== "reset") {
          if (allActionText && SIGNUP_HINT_RE.test(allActionText)) continue;
          fallbackButtons.push(btn);
        }
      }
      const labeledSubmit = explicitSubmits.find((btn) => SUBMIT_BUTTON_RE.test(readRawSubmitButtonText(btn)))
        || explicitSubmits.find((btn) => Boolean(readRawSubmitButtonText(btn)))
        || explicitSubmits[0];
      if (labeledSubmit) return labeledSubmit;
      const hinted = fallbackButtons.find((btn) => SUBMIT_BUTTON_RE.test(readRawSubmitButtonText(btn)));
      if (hinted) return hinted;
      if (group.customButtons && group.customButtons.length > 0) {
        const lastInput = group.inputs[group.inputs.length - 1] || null;
        const leafCustom = group.customButtons.filter(
          (candidate) => !group.customButtons.some(
            (other) => other.el !== candidate.el && other.priority >= candidate.priority && isDescendantOf(other.el, candidate.el),
          ),
        );
        const explicitCustom = leafCustom.find((candidate) => candidate.priority >= 2);
        if (explicitCustom) return explicitCustom.el;
        const classCustom = leafCustom.find((candidate) => (
          candidate.priority >= 1 && (Boolean(group.formEl) || (lastInput && sharesNearbyContainer(candidate.el, lastInput, 3)))
        ));
        if (classCustom) return classCustom.el;
      }
      if (signupExplicitSubmits.length > 0) return signupExplicitSubmits[0];
      if (group.formEl && fallbackButtons.length === 1) return fallbackButtons[0];
      return null;
    }

    const origin = String((typeof location !== "undefined" && location && location.origin) || "");
    const pathname = String((typeof location !== "undefined" && location && location.pathname) || "");
    const pageTitle = String((typeof document !== "undefined" && document && document.title) || "");
    const isWriteRoute = WRITE_ROUTE_RE.test(pathname)
      && !LOGIN_HINT_RE.test(pathname)
      && !SIGNUP_HINT_RE.test(pathname);
    const isExplicitLoginRoute = !isWriteRoute && LOGIN_HINT_RE.test(pathname);

    const preparedGroups = [];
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
        const explicitLabel = extractFieldLabel(el, labelsByFor);
        const kind = classifyKind(el, explicitLabel, placeholder, autocomplete);
        const extractedLabel = explicitLabel || extractAttributeLabelFallback(el, kind);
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
      const ownSignal = [heading, submitLabel || ""].join(" ");
      const isSignup = SIGNUP_HINT_RE.test(ownSignal);
      const isExplicitLogin = !isSignup && LOGIN_HINT_RE.test(ownSignal);
      const hasStandaloneLoginSubmit = Boolean(submitLabel && STANDALONE_LOGIN_VERB_RE.test(submitLabel.trim()));
      const hasComposerBody = group.composerNodes.length > 0 && (
        Boolean(group.formEl)
        || group.composerNodes.some((node) => chosenInputs.some((inp) => sharesNearbyContainer(node, inp, 4)))
      );
      const hasSubjectField = group.inputs.some((el, idx) => {
        const field = idx < fields.length ? fields[idx] : null;
        const hint = [
          readAttr(el, "name"), String(el.id || ""), readAttr(el, "title"),
          field ? field.label : extractFieldLabel(el, labelsByFor),
          field ? (field.placeholder || "") : readAttr(el, "placeholder"),
        ].join(" ");
        return SUBJECT_FIELD_RE.test(hint);
      });
      const isExplicitComposerForm = (hasComposerBody && hasSubjectField)
        || (hasComposerBody && !hasStandaloneLoginSubmit);
      const isContentComposer = isExplicitComposerForm || (!isExplicitLogin && hasSubjectField && !isSignup);
      const isInModal = group.formEl
        ? isInsideModalDialog(group.formEl)
        : chosenInputs.length > 0 && chosenInputs.every((el) => isInsideModalDialog(el));
      const looksLikeAuth = !isContentComposer && (
        hasPassword
        || hasOtp
        || (hasIdentity && LOGIN_HINT_RE.test(contextText))
        || (fields.some((f) => f.kind === "captcha") && (fields.length === 1 || LOGIN_HINT_RE.test(contextText)))
      );
      preparedGroups.push({
        group,
        chosenInputs,
        submitEl,
        submitLabel,
        fields,
        hasPassword,
        hasOtp,
        hasIdentity,
        contextText,
        isSignup,
        isExplicitLogin,
        isContentComposer,
        isInModal,
        looksLikeAuth,
        isInChrome: false,
      });
    }

    const pageHasPrimaryComposer = hasStandalonePrimaryEditor
      || preparedGroups.some((item) => (
        item.isContentComposer
        && !item.isInModal
        && !(item.group.formEl
          ? isInsideChromeLandmark(item.group.formEl, null, false)
          : item.chosenInputs.every((el) => isInsideChromeLandmark(el, null, false)))
      ));
    const includeChromeWrappers = pageHasPrimaryComposer || isWriteRoute;
    for (const item of preparedGroups) {
      item.isInChrome = !item.isInModal && (
        item.group.formEl
          ? isInsideChromeLandmark(item.group.formEl, null, includeChromeWrappers)
          : item.chosenInputs.length > 0 && item.chosenInputs.every(
            (el) => isInsideChromeLandmark(el, null, includeChromeWrappers),
          )
      );
    }

    let best = null;
    for (const item of preparedGroups) {
      const {
        group,
        chosenInputs,
        submitEl,
        submitLabel,
        fields,
        hasPassword,
        hasOtp,
        hasIdentity,
        contextText,
        isSignup,
        isExplicitLogin,
        isContentComposer,
        isInModal,
        isInChrome,
      } = item;
      const hasOtherPrimaryNonChromeForm = preparedGroups.some(
        (other) => other !== item && !other.isInChrome && (other.isContentComposer || other.looksLikeAuth),
      );
      const isSuppressedChromeForm = isInChrome
        && (pageHasPrimaryComposer || isWriteRoute || hasOtherPrimaryNonChromeForm);
      const isSecondaryWidgetOnComposerPage = !isInModal
        && (pageHasPrimaryComposer || isWriteRoute)
        && !isExplicitLoginRoute;
      const isSuppressedForm = isContentComposer || isSuppressedChromeForm || isSecondaryWidgetOnComposerPage;

      let captchaEl = null;
      let captchaRefreshEl = null;
      let captchaBox = null;
      if (!isSuppressedForm && !hasInteractiveCaptcha && group.captchaImages.length > 0) {
        const pickedImage = group.captchaImages.find((img) => {
          const b = readCaptchaImageBox(img);
          return Boolean(b && b.width >= 48);
        }) || group.captchaImages[0];
        let captchaFieldIndex = fields.findIndex((f) => f.kind === "captcha");
        if (captchaFieldIndex < 0 && (hasPassword || hasIdentity)) {
          captchaFieldIndex = fields.findIndex((f, idx) => (
            (f.kind === "text" || (f.kind === "otp" && f.autocomplete !== "one-time-code"))
            && sharesNearbyContainer(chosenInputs[idx], pickedImage, 2)
          ));
          if (captchaFieldIndex >= 0) {
            fields[captchaFieldIndex].kind = "captcha";
            if (!fields[captchaFieldIndex].label) {
              fields[captchaFieldIndex].fallbackKind = "captcha";
            }
            delete fields[captchaFieldIndex].inputMode;
          }
        }
        if (captchaFieldIndex >= 0) {
          const box = readCaptchaImageBox(pickedImage);
          if (box) {
            captchaEl = pickedImage;
            captchaRefreshEl = pickCaptchaRefreshControl(group, pickedImage);
            captchaBox = {
              x: box.x,
              y: box.y,
              width: box.width,
              height: box.height,
              fieldId: fields[captchaFieldIndex].id,
              canRefresh: Boolean(captchaRefreshEl),
            };
          }
        }
      }
      const hasCaptchaField = !isSuppressedForm && fields.some((f) => f.kind === "captcha");
      const isAuthForm = !isSuppressedForm && (
        hasPassword
        || hasOtp
        || (hasIdentity && LOGIN_HINT_RE.test(contextText))
        || (hasCaptchaField && (fields.length === 1 || LOGIN_HINT_RE.test(contextText)))
      );
      if (!isAuthForm) {
        captchaEl = null;
        captchaRefreshEl = null;
        captchaBox = null;
      }
      const hasInlineImageCaptcha = Boolean(isAuthForm && captchaBox);
      const hasUncapturedCaptcha = !isSuppressedForm && (
        hasInteractiveCaptcha
        || (hasGenericCaptchaWidget && !hasInlineImageCaptcha)
        || (hasCaptchaField && !hasInlineImageCaptcha)
      );
      const hasOAuthOrCaptcha = !isSuppressedForm && (hasOAuth || hasUncapturedCaptcha);
      const requiresLiveScreen = hasUncapturedCaptcha;

      let score = 0;
      if (isAuthForm) {
        score = 100;
        if (hasOtp) score += 30;
        if (hasPassword) score += 20;
        if (isExplicitLogin) score += 15;
        if (isSignup) score -= 10;
      }

      const sigInput = [
        origin, pathname, isAuthForm ? "1" : "0", requiresLiveScreen ? "1" : "0",
        ...fields.map((f) => f.kind + ":" + (f.label || f.fallbackKind || f.kind).toLowerCase()),
      ].join("\n");

      const snapshot = {
        signature: hashSignature(sigInput),
        isAuthForm,
        fields,
        submitLabel,
        hasOAuthOrCaptcha,
      };
      if (requiresLiveScreen) {
        snapshot.requiresLiveScreen = true;
      }
      const candidate = {
        score,
        formEl: group.formEl,
        inputs: chosenInputs,
        submitEl,
        captchaEl,
        captchaRefreshEl,
        captchaBox,
        snapshot,
      };
      if (!best || candidate.score > best.score) {
        best = candidate;
      }
    }
    const hasChallengeWall = hasInteractiveCaptcha || hasGenericCaptchaWidget;
    if (
      !best
      && !((pageHasPrimaryComposer || isWriteRoute) && !isExplicitLoginRoute)
      && (hasChallengeWall || (hasOAuth && LOGIN_HINT_RE.test(pathname + " " + pageTitle)))
    ) {
      const sigInput = [origin, pathname, "1", hasChallengeWall ? "1" : "0", "challenge-wall"].join("\n");
      const wallSnapshot = {
        signature: hashSignature(sigInput),
        isAuthForm: true,
        fields: [],
        submitLabel: null,
        hasOAuthOrCaptcha: true,
      };
      if (hasChallengeWall) {
        wallSnapshot.requiresLiveScreen = true;
      }
      return {
        score: 100,
        formEl: null,
        inputs: [],
        submitEl: null,
        captchaEl: null,
        captchaRefreshEl: null,
        captchaBox: null,
        snapshot: wallSnapshot,
      };
    }
    return best;
  }
`;

export const formInspectBody = String.raw`
  const primary = selectPrimaryForm();
  if (!primary) return null;
  return { snapshot: primary.snapshot, captchaBox: primary.captchaBox || null };
`;

export const formRefreshCaptchaBody = String.raw`
  const primary = selectPrimaryForm();
  if (!primary || !primary.snapshot.isAuthForm || primary.snapshot.signature !== payload.signature) {
    return { ok: false, reason: "form_changed" };
  }
  if (!primary.captchaRefreshEl || isDisabledControl(primary.captchaRefreshEl) || typeof primary.captchaRefreshEl.click !== "function") {
    return { ok: false, reason: "refresh_unavailable" };
  }
  primary.captchaRefreshEl.click();
  return { ok: true };
`;

export const formCaptchaReadyBody = String.raw`
  const primary = selectPrimaryForm({ includeLoadingCaptcha: true });
  if (!primary || !primary.captchaEl) return true;
  const tag = String(primary.captchaEl.tagName || "").toUpperCase();
  if (tag !== "IMG") return true;
  return primary.captchaEl.complete !== false
    && (typeof primary.captchaEl.naturalWidth !== "number" || primary.captchaEl.naturalWidth > 0);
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
          bubbles: true, composed: true, inputType: "insertText", data: entry.value,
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
  if (payload.blurAfterFill && fallbackIds.length === 0) {
    const activeEl = getDeepActiveElement();
    if (activeEl && typeof activeEl.blur === "function") {
      activeEl.blur();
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
  const preActiveEl = getDeepActiveElement();
  const preActiveTag = preActiveEl ? String(preActiveEl.tagName || "").toUpperCase() : "";
  if ((preActiveTag === "INPUT" || preActiveTag === "TEXTAREA") && typeof preActiveEl.blur === "function") {
    preActiveEl.blur();
  }
  const primary = selectPrimaryForm();
  if (!primary || !primary.snapshot.isAuthForm || primary.snapshot.signature !== payload.signature) {
    return { submitted: false, reason: "form_changed", method: "none" };
  }
  if (primary.submitEl && !isDisabledControl(primary.submitEl) && typeof primary.submitEl.click === "function") {
    const activeEl = getDeepActiveElement();
    if (activeEl && activeEl !== primary.submitEl && typeof activeEl.blur === "function") {
      activeEl.blur();
    }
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
