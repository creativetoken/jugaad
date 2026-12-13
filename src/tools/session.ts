import { tabState } from "./cdp";
import { csOk } from "./page";

export interface SessionExport {
  url: string;
  capturedAt: string;
  cookies: { name: string; value: string; domain: string; path: string; secure: boolean; httpOnly: boolean; sameSite?: string; expirationDate?: number }[];
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
  authHeader?: string;
  cookieHeader: string;
  netscapeCookieFile: string;
}

function apexAndHost(host: string): string[] {
  const parts = host.split(".");
  const out = new Set([host]);
  if (parts.length > 2) out.add(parts.slice(-2).join("."));
  return [...out];
}

export async function exportSession(tabId: number, domains?: string[]): Promise<SessionExport> {
  if (!chrome.cookies) {
    throw new Error(
      "chrome.cookies is unavailable — this extension was loaded before the 'cookies' permission was added. " +
      "Reload it at chrome://extensions (click the reload icon on its card), then try again.",
    );
  }
  const tab = await chrome.tabs.get(tabId);
  const host = new URL(tab.url!).hostname;
  const doms = domains?.length ? domains : apexAndHost(host);

  const cookies: SessionExport["cookies"] = [];
  const seen = new Set<string>();
  for (const d of doms) {
    for (const domain of [d, `.${d}`]) {
      for (const c of await chrome.cookies.getAll({ domain })) {
        const k = `${c.name}@${c.domain}@${c.path}`;
        if (seen.has(k)) continue;
        seen.add(k);
        cookies.push({ name: c.name, value: c.value, domain: c.domain, path: c.path, secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite, expirationDate: c.expirationDate });
      }
    }
  }

  const storage = await csOk(tabId, { type: "export_storage" }).catch(() => ({ local: {}, session: {} }));
  const st = tabState(tabId);
  const authHeader = st ? [...st.network.values()].reverse().find((n) => n.authHeader)?.authHeader : undefined;
  const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  const netscapeCookieFile = [
    "# Netscape HTTP Cookie File",
    ...cookies.map((c) =>
      [c.domain, c.domain.startsWith(".") ? "TRUE" : "FALSE", c.path, c.secure ? "TRUE" : "FALSE", Math.round(c.expirationDate ?? Date.now() / 1000 + 31536000), c.name, c.value].join("\t"),
    ),
  ].join("\n");

  return { url: tab.url!, capturedAt: new Date().toISOString(), cookies, localStorage: storage.local ?? {}, sessionStorage: storage.session ?? {}, authHeader, cookieHeader, netscapeCookieFile };
}

/** No-op outside a window/document context (the background service worker, where every daemon/CLI call runs) — there's no DOM to click an <a> in, and no point throwing for a side effect the caller usually doesn't even know it asked for (save_files defaults to true). */
export function download(filename: string, content: string, mime = "text/plain") {
  if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") return;
  const url = URL.createObjectURL(new Blob([content], { type: mime }));
  const a = document.createElement("a");
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
