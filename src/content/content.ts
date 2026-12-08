// Per-frame page agent: builds an accessibility-style snapshot and performs element actions by ref.
(() => {
  const w = window as any;
  if (w.__oba) return;
  w.__oba = true;

  const refToEl = new Map<string, WeakRef<Element>>();
  const elToRef = new WeakMap<Element, string>();
  let counter = 0;
  const refFor = (el: Element) => {
    let r = elToRef.get(el);
    if (!r) {
      r = `e${++counter}`;
      elToRef.set(el, r);
      refToEl.set(r, new WeakRef(el));
    }
    return r;
  };
  const getEl = (ref: string): Element => {
    const el = refToEl.get(ref)?.deref();
    if (!el || !el.isConnected) throw new Error(`Unknown or stale ref ${ref}. Call read_page or find again.`);
    return el;
  };

  const SKIP = new Set(["script", "style", "noscript", "template", "svg", "head", "meta", "link", "path"]);
  const INTERACTIVE_SEL =
    "a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=option],[role=switch],[role=combobox],[role=textbox],[role=slider],[contenteditable=''],[contenteditable=true],[tabindex]:not([tabindex='-1']),[onclick]";
  const LANDMARKS = new Set(["navigation", "main", "banner", "contentinfo", "form", "dialog", "search", "complementary", "region", "alertdialog"]);

  const kids = (el: Element): Element[] => {
    if (el instanceof HTMLSlotElement) {
      const a = el.assignedElements({ flatten: true });
      return a.length ? a : Array.from(el.children);
    }
    const sr = (el as HTMLElement).shadowRoot;
    return sr ? Array.from(sr.children) : Array.from(el.children);
  };

  const hidden = (el: Element) => {
    if (el.getAttribute("aria-hidden") === "true" || (el as HTMLElement).hidden) return true;
    const s = getComputedStyle(el);
    return s.display === "none" || s.visibility === "hidden";
  };
  const hasBox = (el: Element) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const isInteractive = (el: Element) => el.matches(INTERACTIVE_SEL);

  const roleOf = (el: Element): string => {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === "input") {
      const t = (el as HTMLInputElement).type;
      if (t === "checkbox" || t === "radio") return t;
      if (["button", "submit", "reset", "image"].includes(t)) return "button";
      if (t === "range") return "slider";
      if (t === "search") return "searchbox";
      if (t === "file") return "file-input";
      return "textbox";
    }
    const map: Record<string, string> = {
      a: "link", button: "button", select: "combobox", textarea: "textbox", img: "img", nav: "navigation", main: "main",
      header: "banner", footer: "contentinfo", form: "form", dialog: "dialog", summary: "button", aside: "complementary",
      h1: "heading", h2: "heading", h3: "heading", h4: "heading", h5: "heading", h6: "heading", iframe: "iframe",
    };
    return map[tag] ?? (el.getAttribute("contenteditable") != null ? "textbox" : tag);
  };

  const squash = (s: string | null | undefined, n = 100) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

  const nameOf = (el: Element): string => {
    const h = el as HTMLElement;
    const lb = el.getAttribute("aria-labelledby");
    if (lb) {
      const t = lb.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
      if (squash(t)) return squash(t);
    }
    const direct = el.getAttribute("aria-label") || el.getAttribute("alt") || el.getAttribute("title");
    if (squash(direct)) return squash(direct);
    if (el instanceof HTMLInputElement && ["button", "submit", "reset"].includes(el.type)) return squash(el.value);
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
      const lab = (el as HTMLInputElement).labels?.[0]?.textContent;
      if (squash(lab)) return squash(lab);
      const ph = (el as HTMLInputElement).placeholder;
      if (ph) return squash(ph);
      return squash(el.getAttribute("name"));
    }
    return squash(h.innerText || el.textContent);
  };

  const describe = (el: Element, ref: string): string => {
    const role = roleOf(el);
    const name = nameOf(el);
    let s = `${role}${name ? ` "${name}"` : ""} [${ref}]`;
    if (el instanceof HTMLInputElement) {
      if (!["button", "submit", "reset", "checkbox", "radio", "file"].includes(el.type)) s += ` type=${el.type}`;
      if (el.type === "checkbox" || el.type === "radio") s += el.checked ? " checked" : " unchecked";
      else if (el.type === "password") s += el.value ? ' value="(hidden)"' : "";
      else if (el.value && !["button", "submit", "reset"].includes(el.type)) s += ` value="${squash(el.value, 60)}"`;
    } else if (el instanceof HTMLTextAreaElement) {
      if (el.value) s += ` value="${squash(el.value, 60)}"`;
    } else if (el instanceof HTMLSelectElement) {
      const opts = Array.from(el.options).slice(0, 15).map((o) => (o.selected ? `*${squash(o.text, 30)}` : squash(o.text, 30)));
      s += ` options=[${opts.join(" | ")}]`;
    } else if (el instanceof HTMLAnchorElement) {
      s += ` href=${el.getAttribute("href")?.slice(0, 120)}`;
    }
    if ((el as HTMLButtonElement).disabled) s += " disabled";
    if (el.getAttribute("aria-expanded")) s += ` expanded=${el.getAttribute("aria-expanded")}`;
    return s;
  };

  const ownText = (el: Element) =>
    squash(Array.from(el.childNodes).filter((n) => n.nodeType === 3).map((n) => n.textContent).join(" "), 200);

  function snapshot(m: any): { text: string; count: number } {
    const prefix: string = m.prefix ?? "";
    const interactiveOnly = m.filter === "interactive";
    const maxDepth: number = m.depth ?? 40;
    const limit: number = m.maxChars ?? 25000;
    const lines: string[] = [];
    let size = 0, count = 0, truncated = false;
    const push = (s: string) => {
      if (truncated) return;
      size += s.length + 1;
      if (size > limit) { truncated = true; return; }
      lines.push(s);
    };
    const walk = (el: Element, depth: number, indent: number) => {
      if (truncated || depth > maxDepth) return;
      const tag = el.tagName.toLowerCase();
      if (SKIP.has(tag) || hidden(el)) return;
      const pad = "  ".repeat(indent);
      const interactive = isInteractive(el);
      let printed = false;
      if (interactive) {
        if (!hasBox(el)) return;
        push(pad + describe(el, prefix + refFor(el)));
        count++;
        return; // children are part of the element's name
      }
      if (tag === "iframe") {
        push(`${pad}iframe src=${(el as HTMLIFrameElement).src.slice(0, 100)}`);
        return;
      }
      if (!interactiveOnly) {
        const role = roleOf(el);
        if (/^h[1-6]$/.test(tag)) {
          push(`${pad}heading "${squash((el as HTMLElement).innerText, 150)}"`);
          return;
        }
        if (LANDMARKS.has(role)) {
          push(`${pad}${role}${el.getAttribute("aria-label") ? ` "${el.getAttribute("aria-label")}"` : ""}`);
          printed = true;
        } else if (tag === "img" && el.getAttribute("alt")) {
          push(`${pad}img "${squash(el.getAttribute("alt"), 100)}"`);
        } else {
          const t = ownText(el);
          if (t) { push(`${pad}text "${t}"`); printed = true; }
        }
      }
      for (const c of kids(el)) walk(c, depth + 1, indent + (printed ? 1 : 0));
    };

    let root: Element | null = document.body;
    if (m.refId) root = getEl(m.refId);
    if (m.header) {
      push(`URL: ${location.href}`);
      push(`Title: ${document.title}`);
      push(`Viewport: ${innerWidth}x${innerHeight}, scrollY ${Math.round(scrollY)} of ${document.documentElement.scrollHeight}`);
    }
    if (root) walk(root, 0, 0);
    if (truncated) lines.push("…[truncated: use filter=interactive, a smaller ref_id subtree, or find]");
    return { text: lines.join("\n"), count };
  }

  function pageText(): string {
    const cands = Array.from(document.querySelectorAll("article, main, [role=main]")) as HTMLElement[];
    const best = cands.sort((a, b) => b.innerText.length - a.innerText.length)[0] ?? document.body;
    return `URL: ${location.href}\nTitle: ${document.title}\n\n${best.innerText}`;
  }

  const native = (el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };

  function formInput(ref: string, value: unknown): string {
    const el = getEl(ref) as HTMLElement;
    el.scrollIntoView({ block: "center" });
    el.focus?.();
    if (el instanceof HTMLSelectElement) {
      const v = String(value).toLowerCase();
      const i = Array.from(el.options).findIndex((o) => o.value.toLowerCase() === v || o.text.trim().toLowerCase() === v);
      if (i < 0) throw new Error(`No option "${value}". Options: ${Array.from(el.options).map((o) => o.text.trim()).join(" | ")}`);
      el.selectedIndex = i;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return `Selected "${el.options[i].text.trim()}"`;
    }
    if (el instanceof HTMLInputElement) {
      if (el.type === "file") throw new Error("Use file_upload for file inputs");
      if (el.type === "checkbox" || el.type === "radio") {
        const want = value === true || value === "true";
        if (el.checked !== want) el.click();
        return `${el.type} is now ${el.checked ? "checked" : "unchecked"}`;
      }
      native(el, String(value));
      return `Set value to "${el.type === "password" ? "(hidden)" : squash(String(value), 80)}"`;
    }
    if (el instanceof HTMLTextAreaElement) {
      native(el, String(value));
      return `Set value to "${squash(String(value), 80)}"`;
    }
    if (el.isContentEditable) {
      el.focus();
      document.execCommand("selectAll");
      document.execCommand("insertText", false, String(value));
      return "Set contenteditable text";
    }
    throw new Error(`Element ${ref} is not a form field`);
  }

  const toFile = (f: { name: string; type?: string; dataUrl: string }) => {
    const [head, b64] = f.dataUrl.split(",");
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], f.name, { type: f.type || /data:([^;]+)/.exec(head)?.[1] || "application/octet-stream" });
  };

  chrome.runtime.onMessage.addListener((msg, _s, respond) => {
    try {
      switch (msg.type) {
        case "snapshot":
          respond(snapshot(msg));
          break;
        case "text":
          respond({ text: pageText() });
          break;
        case "ref_point": {
          const el = getEl(msg.ref);
          el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" as ScrollBehavior });
          const r = el.getBoundingClientRect();
          respond({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
          break;
        }
        case "focus": {
          const el = getEl(msg.ref) as HTMLElement;
          el.scrollIntoView({ block: "center" });
          el.focus();
          if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) el.select?.();
          respond({ ok: true });
          break;
        }
        case "dom_click": {
          const el = getEl(msg.ref) as HTMLElement;
          el.scrollIntoView({ block: "center" });
          el.click();
          respond({ ok: true });
          break;
        }
        case "scroll_to":
          getEl(msg.ref).scrollIntoView({ block: "center", behavior: "instant" as ScrollBehavior });
          respond({ ok: true });
          break;
        case "form_input":
          respond({ text: formInput(msg.ref, msg.value) });
          break;
        case "set_files": {
          const el = getEl(msg.ref);
          if (!(el instanceof HTMLInputElement) || el.type !== "file") throw new Error(`${msg.ref} is not a file input`);
          const dt = new DataTransfer();
          for (const f of msg.files) dt.items.add(toFile(f));
          el.files = dt.files;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          respond({ text: `Attached ${dt.files.length} file(s)` });
          break;
        }
        case "drop_files": {
          const target = document.elementFromPoint(msg.x, msg.y);
          if (!target) throw new Error("Nothing at those coordinates");
          const dt = new DataTransfer();
          for (const f of msg.files) dt.items.add(toFile(f));
          const o = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: msg.x, clientY: msg.y };
          for (const t of ["dragenter", "dragover", "drop"]) target.dispatchEvent(new DragEvent(t, o));
          respond({ text: `Dropped ${dt.files.length} file(s) on <${target.tagName.toLowerCase()}>` });
          break;
        }
        case "viewport":
          respond({ w: innerWidth, h: innerHeight });
          break;
        case "export_storage": {
          const local: Record<string, string> = {};
          const sess: Record<string, string> = {};
          try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i)!; local[k] = localStorage.getItem(k) ?? ""; } } catch { /* storage blocked */ }
          try { for (let i = 0; i < sessionStorage.length; i++) { const k = sessionStorage.key(i)!; sess[k] = sessionStorage.getItem(k) ?? ""; } } catch { /* storage blocked */ }
          respond({ local, session: sess });
          break;
        }
        case "click_at": {
          let el = document.elementFromPoint(msg.x, msg.y) as HTMLElement | null;
          while (el?.shadowRoot) {
            const inner = el.shadowRoot.elementFromPoint(msg.x, msg.y) as HTMLElement | null;
            if (!inner || inner === el) break;
            el = inner;
          }
          if (!el) throw new Error("Nothing at those coordinates");
          const btn = msg.button === "right" ? 2 : msg.button === "middle" ? 1 : 0;
          const o = { bubbles: true, cancelable: true, composed: true, clientX: msg.x, clientY: msg.y, view: window, button: btn, buttons: 1 << btn };
          for (let i = 1; i <= (msg.count || 1); i++) {
            el.dispatchEvent(new PointerEvent("pointerdown", o));
            el.dispatchEvent(new MouseEvent("mousedown", { ...o, detail: i }));
            el.focus?.();
            el.dispatchEvent(new PointerEvent("pointerup", o));
            el.dispatchEvent(new MouseEvent("mouseup", { ...o, detail: i }));
            if (btn === 0) el.click();
          }
          if (btn === 2) el.dispatchEvent(new MouseEvent("contextmenu", o));
          if (btn === 0 && msg.count === 2) el.dispatchEvent(new MouseEvent("dblclick", { ...o, detail: 2 }));
          respond({ text: `<${el.tagName.toLowerCase()}>` });
          break;
        }
        case "insert_text": {
          const el = document.activeElement as HTMLElement | null;
          if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
            const s = el.selectionStart ?? el.value.length, e = el.selectionEnd ?? s;
            native(el, el.value.slice(0, s) + msg.text + el.value.slice(e));
            try { el.setSelectionRange(s + msg.text.length, s + msg.text.length); } catch { /* unsupported input type */ }
          } else if (el?.isContentEditable) {
            document.execCommand("insertText", false, msg.text);
          } else throw new Error("No focused editable element. Click or focus a field first.");
          respond({ ok: true });
          break;
        }
        case "key": {
          const parts = String(msg.combo).split("+").filter(Boolean);
          const key = parts.pop() ?? "";
          const mods = parts.map((p) => p.toLowerCase());
          const name = key.length === 1 ? key : ({ enter: "Enter", return: "Enter", tab: "Tab", esc: "Escape", escape: "Escape", space: " ", backspace: "Backspace", delete: "Delete", up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight" } as Record<string, string>)[key.toLowerCase()] ?? key;
          const el = (document.activeElement as HTMLElement) || document.body;
          const o = { key: name, bubbles: true, cancelable: true, ctrlKey: mods.includes("ctrl") || mods.includes("control"), metaKey: mods.some((m) => ["meta", "cmd", "command"].includes(m)), shiftKey: mods.includes("shift"), altKey: mods.includes("alt") };
          const notPrevented = el.dispatchEvent(new KeyboardEvent("keydown", o));
          if (name.length === 1) el.dispatchEvent(new KeyboardEvent("keypress", o));
          el.dispatchEvent(new KeyboardEvent("keyup", o));
          if (notPrevented) {
            if (name === "Enter") {
              if (el instanceof HTMLButtonElement || el instanceof HTMLAnchorElement) el.click();
              else if (el instanceof HTMLInputElement && el.form) el.form.requestSubmit();
            } else if (name === " " && (el instanceof HTMLButtonElement || (el instanceof HTMLInputElement && ["checkbox", "radio", "button"].includes(el.type)))) el.click();
            else if (name.toLowerCase() === "a" && (o.ctrlKey || o.metaKey)) (el as HTMLInputElement).select?.();
            else if (name === "Backspace" && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) {
              const s = el.selectionStart ?? el.value.length, e = el.selectionEnd ?? s;
              native(el, s === e ? el.value.slice(0, Math.max(0, s - 1)) + el.value.slice(e) : el.value.slice(0, s) + el.value.slice(e));
            }
          }
          respond({ ok: true });
          break;
        }
        case "scroll_by":
          window.scrollBy({ left: msg.dx, top: msg.dy, behavior: "instant" as ScrollBehavior });
          respond({ ok: true });
          break;
        default:
          return false;
      }
    } catch (e) {
      respond({ error: (e as Error).message });
    }
    return false;
  });
})();
