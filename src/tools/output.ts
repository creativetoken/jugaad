import { recorder, encodeGif } from "./gif";
import { approveDomains } from "./state";
import { resolveTab } from "./target";
import type { Tool } from "./types";
import { blobToDataUrl, obj, TAB_ID } from "./util";

export const gifCreator: Tool = {
  spec: {
    name: "gif_creator",
    description:
      "Record the session as an animated GIF. start_recording captures a first frame; every computer action afterwards adds a frame (clicks are circled). stop_recording ends capture; export encodes and downloads the GIF; clear discards frames.",
    parameters: obj(
      { action: { type: "string", enum: ["start_recording", "stop_recording", "export", "clear"] }, filename: { type: "string" }, tabId: TAB_ID },
      ["action"],
    ),
  },
  async run(a, ctx) {
    switch (a.action) {
      case "start_recording": {
        const tabId = await resolveTab(a, ctx, { guard: true, cdp: true });
        recorder.frames = [];
        recorder.on = true;
        await recorder.capture(tabId);
        return "Recording started. Perform actions with the computer tool, then stop_recording and export.";
      }
      case "stop_recording":
        recorder.on = false;
        return `Recording stopped with ${recorder.frames.length} frames.`;
      case "clear":
        recorder.on = false;
        recorder.frames = [];
        return "Cleared.";
      case "export": {
        if (!recorder.frames.length) throw new Error("No frames recorded");
        const blob = await encodeGif(recorder.frames);
        const name = (a.filename || `recording-${Date.now()}`).replace(/\.gif$/i, "") + ".gif";
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url; link.download = name; link.click();
        ctx.ui.image(url, name);
        void blobToDataUrl;
        return `Exported ${recorder.frames.length} frames to ${name} (saved to Downloads, shown in the panel).`;
      }
      default:
        throw new Error(`Unknown action ${a.action}`);
    }
  },
};

export const updatePlan: Tool = {
  spec: {
    name: "update_plan",
    description:
      "Present your plan to the user for approval BEFORE acting on the web. List every domain you expect to visit and the steps you will take. Approval pre-authorises those domains for this session. If rejected, stop and ask what to change.",
    parameters: obj(
      { domains: { type: "array", items: { type: "string" } }, steps: { type: "array", items: { type: "string" } } },
      ["domains", "steps"],
    ),
  },
  async run(a, ctx) {
    const ok = await ctx.ui.confirmPlan({ domains: a.domains ?? [], steps: a.steps ?? [] });
    if (!ok) return "The user REJECTED the plan. Do not proceed; ask what they'd like to change.";
    approveDomains(a.domains ?? []);
    return "The user approved the plan. Proceed.";
  },
};

export const turnAnswerStart: Tool = {
  spec: {
    name: "turn_answer_start",
    description: "Call this immediately before writing your final answer to the user (after all browsing is done).",
    parameters: obj({}),
  },
  async run(_a, ctx) {
    ctx.ui.answerStart();
    return "OK. Write the final answer now.";
  },
};
