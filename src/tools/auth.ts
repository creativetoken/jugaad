import { audit } from "./audit";
import { ensureAttached } from "./cdp";
import { fullSnapshot, csOk } from "./page";
import { locate } from "./perception";
import { checkScope } from "./scope";
import { download, exportSession } from "./session";
import { resolveTab } from "./target";
import { waitLoaded } from "./navigation";
import { freshTotp } from "./totp";
import type { Tool, ToolContext } from "./types";
import { obj, sleep, TAB_ID } from "./util";

interface Pending {
  tabId: number;
  host: string;
  scope?: string[];
  createdAt: number;
  successUrlPattern?: string;
  successText?: string;
}
const pending = new Map<string, Pending>();
const newId = () => `auth_${Math.random().toString(36).slice(2, 10)}`;

async function findField(
  tabId: number,
  ctx: ToolContext,
  kind: "username" | "password" | "otp" | "submit",
): Promise<string | undefined> {
  // Fully LLM-assisted: no regex/keyword pre-filtering, so unusual layouts (and other languages) still work.
  const query = {
    username: "the email, username or phone number field to log in with (not the password field)",
    password: "the password field",
    otp: "the one-time passcode / verification code input field (for 2FA/MFA)",
    submit: "the button to submit the login/sign-in form (sign in, log in, continue, verify, etc.)",
  }[kind];
  const found = await locate(tabId, query, ctx).catch(() => []);
  return found[0]?.ref;
}

function detectChallenge(snap: string): boolean {
  return /recaptcha|hcaptcha|turnstile|cf-challenge|verify you are human|i.?m not a robot/i.test(snap);
}

function loggedIn(snap: string, url: string, successUrlPattern?: string, successText?: string): boolean {
  if (successUrlPattern && new RegExp(successUrlPattern, "i").test(url)) return true;
  if (successText && new RegExp(successText, "i").test(snap)) return true;
  if (successUrlPattern || successText) return false;
  return /sign.?out|log.?out|my account|my profile|welcome back/i.test(snap) && !/log.?in|sign.?in/i.test(url);
}

async function submit(tabId: number, ctx: ToolContext): Promise<void> {
  const submitRef = await findField(tabId, ctx, "submit");
  if (submitRef) await csOk(tabId, { type: "dom_click", ref: submitRef });
  else await csOk(tabId, { type: "key", combo: "Enter" });
  await sleep(1500);
}

const CODE_LANGUAGE = /verification code|one-time (code|passcode)|security code|enter.{0,20}code\b|\botp\b|2fa|authenticator app/i;
const EMAIL_LINK_LANGUAGE = /sent you (an|a) (email|link)|check your (email|inbox)|click the link|verify your email|confirm your email address/i;

/**
 * Always show the human what the page actually looks like at a decision point — independent of whether the
 * model has vision. Only forwarded into the model's own context when ctx.vision is on.
 */
async function showHuman(tabId: number, ctx: ToolContext, caption: string): Promise<{ id: string; dataUrl: string }[]> {
  try {
    const { captureViewport } = await import("./cdp");
    const shot = await captureViewport(tabId);
    ctx.ui.image(shot.dataUrl, caption);
    return ctx.vision ? [{ id: `${newId()}_shot`, dataUrl: shot.dataUrl }] : [];
  } catch {
    return [];
  }
}

export const authLogin: Tool = {
  spec: {
    name: "auth_login",
    description:
      "Log in to a web app with credentials supplied here (never put secrets in chat text; they are substituted directly into the form, not sent to the model). " +
      "`url` can be the site's homepage or any page — if it doesn't have a login form, this tool finds and follows the sign-in link itself, so don't pre-navigate or click through the login UI yourself; call this tool directly. " +
      "Handles TOTP automatically if totp_secret is given. If the app asks for an emailed/texted code you don't have yet, this returns status=need_otp " +
      "with a session_id — call auth_login again with that session_id and email_otp/sms_otp once you have the code. If the app instead emails a verification " +
      "LINK rather than a code, this returns status=need_email_link — a human must click that link in the same browser, then call auth_login again with session_id. " +
      "If a CAPTCHA/bot-check appears, returns status=challenge with a screenshot for a human to solve in this browser, then call again with session_id to continue. " +
      "Every paused/failed status includes a screenshot (shown to the human regardless of model vision) and the page's own text, since the detection can be wrong. " +
      "On success, call auth_export_session to get the session (cookies, tokens) back.",
    parameters: obj(
      {
        url: { type: "string", description: "Login page URL. Omit when resuming with session_id." },
        username: { type: "string" },
        password: { type: "string" },
        totp_secret: { type: "string", description: "Base32 TOTP seed; a fresh code is generated locally" },
        email_otp: { type: "string", description: "A code you already retrieved from email" },
        sms_otp: { type: "string", description: "A code you already retrieved from SMS" },
        scope: { type: "array", items: { type: "string" }, description: "In-scope hosts for this engagement. Out-of-scope redirects are reported, not blocked." },
        success_url_pattern: { type: "string", description: "Regex matched against the URL once signed in" },
        success_text: { type: "string", description: "Regex matched against page text once signed in" },
        session_id: { type: "string", description: "Resume a paused login (need_otp / challenge) with this id" },
        tabId: TAB_ID,
      },
      [],
    ),
  },
  async run(a, ctx) {
    let tabId: number;
    let scope = a.scope as string[] | undefined;
    let successUrlPattern = a.success_url_pattern as string | undefined;
    let successText = a.success_text as string | undefined;

    if (a.session_id) {
      const p = pending.get(a.session_id);
      if (!p) return `Unknown or expired session_id ${a.session_id}. Start over with auth_login + url.`;
      pending.delete(a.session_id);
      tabId = p.tabId;
      scope = scope ?? p.scope;
      successUrlPattern = successUrlPattern ?? p.successUrlPattern;
      successText = successText ?? p.successText;
    } else {
      if (!a.url) throw new Error("`url` is required for a new login");
      tabId = await resolveTab(a, ctx, { guard: false });
      await ensureAttached(tabId).catch(() => {}); // best-effort: console/network capture for the session export later
      const { host, inScope } = checkScope(a.url, scope);
      await audit({ host, action: "auth_login:navigate", detail: inScope ? undefined : "out of scope" });
      await chrome.tabs.update(tabId, { url: a.url });
      await new Promise<void>((resolve) => {
        const l = (id: number, info: chrome.tabs.TabChangeInfo) => { if (id === tabId && info.status === "complete") { chrome.tabs.onUpdated.removeListener(l); resolve(); } };
        chrome.tabs.onUpdated.addListener(l);
        setTimeout(resolve, 20000);
      });

      if (!a.username || !a.password) return "Provide `username` and `password` to log in.";

      let usernameRef = await findField(tabId, ctx, "username");
      let passwordRef = await findField(tabId, ctx, "password");
      if (!usernameRef || !passwordRef) {
        // `url` may be a homepage rather than the login form itself: follow the sign-in entry point once, then retry.
        const entry = await locate(tabId, "the sign in / log in / my account link or button that opens the login form", ctx).catch(() => []);
        if (entry.length) {
          await csOk(tabId, { type: "dom_click", ref: entry[0].ref });
          await waitLoaded(tabId).catch(() => {});
          await sleep(500);
          usernameRef = await findField(tabId, ctx, "username");
          passwordRef = await findField(tabId, ctx, "password");
        }
      }
      if (!usernameRef || !passwordRef) {
        const tabNow = await chrome.tabs.get(tabId);
        return `Could not find a username/password form starting from ${a.url} (now at ${tabNow.url}). The site may use SSO or a multi-step flow — inspect with read_page and tell me how to proceed.`;
      }
      await csOk(tabId, { type: "form_input", ref: usernameRef, value: a.username });
      await csOk(tabId, { type: "form_input", ref: passwordRef, value: a.password });
      await submit(tabId, ctx);
    }

    // Post-submit: scope check on wherever we landed (redirects, SSO).
    const tab = await chrome.tabs.get(tabId);
    const { host, inScope } = checkScope(tab.url || "", scope);
    const scopeNote = inScope ? "" : `\n⚠️ Now on ${host}, which is not in the declared scope. Reported, not blocked — confirm this is expected before continuing.`;
    await audit({ host, action: "auth_login:post_submit", detail: inScope ? undefined : "out of scope" });

    let snap = await fullSnapshot(tabId, { filter: "all", maxChars: 20000 }).catch(() => "");
    const excerpt = () => `\n\nWhat the page actually shows (first lines):\n${snap.split("\n").slice(0, 25).join("\n")}`;

    if (detectChallenge(snap)) {
      const id = newId();
      pending.set(id, { tabId, host, scope, createdAt: Date.now(), successUrlPattern, successText });
      const images = await showHuman(tabId, ctx, "auth_login: possible CAPTCHA/bot-check");
      return {
        text: `Status: challenge\nsession_id: ${id}\nA CAPTCHA or bot-check appeared on ${tab.url}. Have a human complete it in this browser tab, then call auth_login again with session_id: "${id}" to continue.${scopeNote}${excerpt()}`,
        images,
      };
    }

    if (loggedIn(snap, tab.url || "", successUrlPattern, successText)) {
      await audit({ host, action: "auth_login:success" });
      return `Status: success\nLogged in at ${tab.url}.${scopeNote}\nCall auth_export_session to retrieve cookies/tokens for the calling agent.`;
    }

    // Not yet logged in. Require corroborating page-text evidence before trusting an OTP field match — an
    // LLM asked "find the code field" will often force a match even when none really fits.
    const hasCodeLanguage = CODE_LANGUAGE.test(snap);
    const hasEmailLinkLanguage = !hasCodeLanguage && EMAIL_LINK_LANGUAGE.test(snap);
    const otpRef = hasCodeLanguage ? await findField(tabId, ctx, "otp") : undefined;

    if (otpRef) {
      let code = a.email_otp || a.sms_otp;
      if (!code && a.totp_secret) code = await freshTotp(a.totp_secret);
      if (!code) {
        const id = newId();
        pending.set(id, { tabId, host, scope, createdAt: Date.now(), successUrlPattern, successText });
        const channelGuess = /email/i.test(snap) ? "email" : /sms|text|phone/i.test(snap) ? "sms" : "email or sms";
        const images = await showHuman(tabId, ctx, "auth_login: one-time code requested");
        return {
          text: `Status: need_otp\nsession_id: ${id}\nchannel: ${channelGuess}\n${tab.url} is asking for a one-time code. Retrieve it, then call auth_login again with session_id: "${id}" and email_otp or sms_otp set.${scopeNote}${excerpt()}`,
          images,
        };
      }
      await csOk(tabId, { type: "form_input", ref: otpRef, value: code });
      await submit(tabId, ctx);
      snap = await fullSnapshot(tabId, { filter: "all", maxChars: 20000 }).catch(() => "");
      const tab2 = await chrome.tabs.get(tabId);
      if (loggedIn(snap, tab2.url || "", successUrlPattern, successText)) {
        await audit({ host, action: "auth_login:success" });
        return `Status: success\nLogged in at ${tab2.url}.${scopeNote}\nCall auth_export_session to retrieve cookies/tokens for the calling agent.`;
      }
      await audit({ host, action: "auth_login:failed", detail: "otp rejected" });
      const images = await showHuman(tabId, ctx, "auth_login: code rejected or login still failed");
      return { text: `Status: failed\nThe code was rejected (or login still failed) at ${tab2.url}. Not retrying automatically — check the code/credentials and call auth_login again if you want another attempt.${scopeNote}${excerpt()}`, images };
    }

    if (hasEmailLinkLanguage) {
      const id = newId();
      pending.set(id, { tabId, host, scope, createdAt: Date.now(), successUrlPattern, successText });
      await audit({ host, action: "auth_login:need_email_link" });
      const images = await showHuman(tabId, ctx, "auth_login: email verification link requested");
      return {
        text:
          `Status: need_email_link\nsession_id: ${id}\n${tab.url} appears to be asking for a verification link sent by email, not a typed code — open the email ` +
          `and click the link in this same browser (profile), then call auth_login again with session_id: "${id}" to re-check the signed-in state (no otp field to fill).${scopeNote}${excerpt()}`,
        images,
      };
    }

    await audit({ host, action: "auth_login:failed" });
    const images = await showHuman(tabId, ctx, "auth_login: not signed in after submitting — unclear why");
    return {
      text:
        `Status: failed\nStill not signed in at ${tab.url} after submitting. Not retrying automatically. No code or email-link language detected on the page, and the ` +
        `success check didn't match either — success_url_pattern/success_text may be too strict, or something unexpected happened (wrong password message, locked account, rate limit). Inspect with read_page.${scopeNote}${excerpt()}`,
      images,
    };
  },
};

export const authExportSession: Tool = {
  spec: {
    name: "auth_export_session",
    description:
      "Export the current session for this tab (cookies, localStorage/sessionStorage, any captured Authorization header) so it can be handed back to the calling agent. " +
      "Returns JSON plus a ready-to-use Cookie header. Also saves cookies.json and cookies.txt (Netscape format) to Downloads.",
    parameters: obj({ domains: { type: "array", items: { type: "string" } }, save_files: { type: "boolean" }, tabId: TAB_ID }, []),
  },
  async run(a, _ctx) {
    const tabId = await resolveTab(a, _ctx, { guard: false });
    const exp = await exportSession(tabId, a.domains);
    await audit({ host: new URL(exp.url).hostname, action: "auth_export_session" });
    if (a.save_files !== false) {
      download("cookies.json", JSON.stringify(exp, null, 2), "application/json");
      download("cookies.txt", exp.netscapeCookieFile, "text/plain");
    }
    return (
      `Session for ${exp.url} (captured ${exp.capturedAt}):\n\n` +
      `Cookie header:\n${exp.cookieHeader || "(none found)"}\n\n` +
      (exp.authHeader ? `Authorization header seen on the wire:\n${exp.authHeader}\n\n` : "") +
      `Full export (cookies, localStorage, sessionStorage):\n${JSON.stringify(exp, null, 1)}`
    );
  },
};
