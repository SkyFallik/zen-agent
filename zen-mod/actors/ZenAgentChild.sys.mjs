const INTERACTIVE_SELECTOR = [
  "a[href]",
  "button",
  "input:not([type='hidden'])",
  "textarea",
  "select",
  "[role='button']",
  "[role='link']",
  "[role='tab']",
  "[role='menuitem']",
  "[contenteditable='true']",
].join(",");

const SENSITIVE_AUTOCOMPLETE_RE = /\b(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp)\b/i;

export class ZenAgentChild extends JSWindowActorChild {
  constructor() {
    super();
    this._refs = new Map();
  }

  receiveMessage(message) {
    const data = message.data || {};
    switch (message.name) {
      case "ZenAgent:Snapshot":
        return this._snapshot(data.maxChars || 12000);
      case "ZenAgent:ReadPage":
        return this._readPage(data.offset || 0, data.maxChars || 16000);
      case "ZenAgent:Click":
        return this._click(data.ref, data.selector);
      case "ZenAgent:Type":
        return this._type(data.ref, data.selector, data.text || "", data.clear !== false, Boolean(data.submit));
      case "ZenAgent:Scroll":
        return this._scroll(data.direction || "down", data.amount || 800);
      default:
        throw new Error(`Unknown ZenAgent actor command: ${message.name}`);
    }
  }

  _resolveTarget(ref, selector) {
    if (ref && this._refs.has(ref)) {
      const candidate = this._refs.get(ref);
      if (candidate && candidate.isConnected) return candidate;
    }
    if (selector) {
      return this.document.querySelector(selector);
    }
    return null;
  }

  _isVisible(el) {
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const style = this.contentWindow.getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
  }

  _isSensitiveField(el) {
    if (!el) return false;
    const tag = el.tagName?.toLowerCase();
    const type = (el.getAttribute?.("type") || "").toLowerCase();
    if (tag === "input" && type === "password") return true;
    const ac = el.getAttribute?.("autocomplete") || "";
    if (SENSITIVE_AUTOCOMPLETE_RE.test(ac)) return true;
    return false;
  }

  _getSafeLabel(node) {
    const tag = node.tagName.toLowerCase();
    const aria = node.getAttribute("aria-label") || "";
    if (aria.trim()) return aria;

    if (tag === "input" || tag === "textarea" || tag === "select") {
      // Never read node.value (protects passwords and filled form secrets from leaking to the model)
      let associatedLabel = "";
      if (node.labels && node.labels.length > 0) {
        associatedLabel = Array.from(node.labels)
          .map((l) => l.innerText || l.textContent || "")
          .join(" ");
      }
      return (
        associatedLabel ||
        node.getAttribute("placeholder") ||
        node.getAttribute("title") ||
        node.getAttribute("name") ||
        ""
      );
    }

    return node.innerText || node.getAttribute("title") || node.getAttribute("alt") || "";
  }

  _snapshot(maxChars) {
    const doc = this.document;
    this._refs.clear();

    const elements = [];
    const nodes = doc.querySelectorAll(INTERACTIVE_SELECTOR);
    let idx = 1;

    for (const node of nodes) {
      if (elements.length >= 160) break;
      if (!this._isVisible(node)) continue;

      const ref = `e${idx++}`;
      this._refs.set(ref, node);

      const tag = node.tagName.toLowerCase();
      const role = node.getAttribute("role") || undefined;
      const type = node.getAttribute("type") || undefined;
      const rawText = this._getSafeLabel(node).replace(/\s+/g, " ").trim().slice(0, 90);
      const href = tag === "a" ? (node.getAttribute("href") || "").slice(0, 140) : undefined;

      const entry = { ref, tag };
      if (role) entry.role = role;
      if (type) entry.type = type;
      if (rawText) entry.label = rawText;
      if (href) entry.href = href;
      if (tag === "input" || tag === "textarea" || tag === "select") {
        if (type === "checkbox" || type === "radio") {
          entry.checked = Boolean(node.checked);
        } else if (this._isSensitiveField(node)) {
          entry.sensitive = true;
        }
      }
      elements.push(entry);
    }

    const fullText = ((doc.body && doc.body.innerText) || "").replace(/\n{3,}/g, "\n\n").trim();
    const text = fullText.slice(0, maxChars);

    return {
      title: doc.title || "",
      url: doc.location ? doc.location.href : "",
      scrollY: this.contentWindow.scrollY,
      scrollHeight: doc.documentElement ? doc.documentElement.scrollHeight : 0,
      truncated: fullText.length > maxChars,
      totalChars: fullText.length,
      elements,
      text,
    };
  }

  _readPage(offset, maxChars) {
    const doc = this.document;
    const fullText = ((doc.body && doc.body.innerText) || "").replace(/\n{3,}/g, "\n\n").trim();
    const start = Math.max(0, offset);
    const slice = fullText.slice(start, start + maxChars);
    return {
      title: doc.title || "",
      url: doc.location ? doc.location.href : "",
      offset: start,
      returnedChars: slice.length,
      totalChars: fullText.length,
      hasMore: start + slice.length < fullText.length,
      text: slice,
    };
  }

  _click(ref, selector) {
    const el = this._resolveTarget(ref, selector);
    if (!el) {
      throw new Error(`Element not found (${ref || selector || "none"}). Run browser_snapshot first.`);
    }
    el.scrollIntoView({ behavior: "instant", block: "center" });
    el.focus?.();
    el.click();
    return {
      ok: true,
      tag: el.tagName.toLowerCase(),
      label: this._getSafeLabel(el).replace(/\s+/g, " ").trim().slice(0, 80),
      url: this.document.location ? this.document.location.href : "",
    };
  }

  _type(ref, selector, text, clear, submit) {
    const el = this._resolveTarget(ref, selector);
    if (!el) {
      throw new Error(`Input not found (${ref || selector || "none"}). Run browser_snapshot first.`);
    }
    if (this._isSensitiveField(el)) {
      throw new Error("Refusing to type into password or payment fields via browser_type.");
    }
    el.scrollIntoView({ behavior: "instant", block: "center" });
    el.focus();

    const win = this.contentWindow;
    if (el.isContentEditable) {
      if (clear) el.textContent = "";
      el.textContent = (el.textContent || "") + text;
      el.dispatchEvent(new win.InputEvent("input", { bubbles: true, data: text }));
    } else {
      const proto =
        el.tagName === "TEXTAREA" ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      const nextVal = clear ? text : (el.value || "") + text;
      if (setter) {
        setter.call(el, nextVal);
      } else {
        el.value = nextVal;
      }
      el.dispatchEvent(new win.Event("input", { bubbles: true }));
      el.dispatchEvent(new win.Event("change", { bubbles: true }));
    }

    if (submit) {
      el.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
      el.dispatchEvent(new win.KeyboardEvent("keyup", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
      if (el.form) {
        if (typeof el.form.requestSubmit === "function") {
          el.form.requestSubmit();
        } else {
          el.form.submit();
        }
      }
    }

    return { ok: true, typedChars: text.length, submitted: submit };
  }

  _scroll(direction, amount) {
    const win = this.contentWindow;
    const docEl = this.document.documentElement;
    if (direction === "top") {
      win.scrollTo({ top: 0, behavior: "smooth" });
    } else if (direction === "bottom") {
      win.scrollTo({ top: docEl.scrollHeight, behavior: "smooth" });
    } else if (direction === "up") {
      win.scrollBy({ top: -amount, behavior: "smooth" });
    } else {
      win.scrollBy({ top: amount, behavior: "smooth" });
    }
    return {
      ok: true,
      scrollY: win.scrollY,
      scrollHeight: docEl.scrollHeight,
      innerHeight: win.innerHeight,
    };
  }
}
