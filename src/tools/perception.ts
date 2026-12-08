import { cs, csOk, fullSnapshot, parseRef } from "./page";
import { resolveTab } from "./target";
import type { Tool, ToolContext } from "./types";
import { clip, obj, TAB_ID } from "./util";

export const readPage: Tool = {
  spec: {
    name: "read_page",
    description:
      "Get an accessibility-style tree of the page (including iframes and shadow DOM). Interactive elements carry refs like [e12] usable with computer/form_input/etc. Use filter=interactive for a compact list; pass ref_id to read one subtree.",
    parameters: obj({
      filter: { type: "string", enum: ["all", "interactive"], description: "Default: all" },
      depth: { type: "number", description: "Max tree depth" },
      ref_id: { type: "string", description: "Only return the subtree under this ref" },
      tabId: TAB_ID,
    }),
  },
  async run(a, ctx) {
    const tabId = await resolveTab(a, ctx);
    if (a.ref_id) {
      const { frameId, local } = parseRef(a.ref_id);
      const prefix = frameId ? `f${frameId}.` : "";
      return (await csOk(tabId, { type: "snapshot", refId: local, prefix, filter: a.filter, depth: a.depth }, frameId)).text;
    }
    return fullSnapshot(tabId, { filter: a.filter, depth: a.depth });
  },
};

export const getPageText: Tool = {
  spec: {
    name: "get_page_text",
    description: "Extract the main readable text of the page (article/main content). Best for reading long content cheaply.",
    parameters: obj({ tabId: TAB_ID }),
  },
  async run(a, ctx) {
    const tabId = await resolveTab(a, ctx);
    return clip((await csOk(tabId, { type: "text" })).text, 50000);
  },
};

/** Shared by `find` and auth helpers: resolve a natural-language description to refs, LLM-assisted with a keyword fallback. */
export async function locate(tabId: number, query: string, ctx: ToolContext): Promise<{ ref: string; line: string }[]> {
  const snap = await fullSnapshot(tabId, { filter: "all", maxChars: 40000 });
  const lines = snap.split("\n");
  const byRef = new Map<string, string>();
  for (const l of lines) {
    const m = /\[((?:f\d+\.)?e\d+)\]/.exec(l);
    if (m) byRef.set(m[1], l.trim());
  }
  let refs: string[] = [];
  try {
    const res = await ctx.llm.chat(
      [
        {
          role: "system",
          content:
            'You locate elements in an accessibility snapshot. Reply with ONLY a JSON array (max 10) of ref strings, best match first, e.g. ["e3","e9"]. Use only refs present in the snapshot. Reply [] if nothing matches.',
        },
        { role: "user", content: `Description: ${query}\n\nSnapshot:\n${snap}` },
      ],
      [],
      ctx.signal,
    );
    const arr = JSON.parse(/\[[\s\S]*\]/.exec(res.content ?? "")?.[0] ?? "[]");
    refs = arr.filter((r: unknown) => typeof r === "string" && byRef.has(r)).slice(0, 10);
  } catch {
    /* fall back to keyword scoring */
  }
  if (!refs.length) {
    const words = String(query).toLowerCase().split(/\W+/).filter((w) => w.length > 1);
    refs = [...byRef.entries()]
      .map(([r, l]) => ({ r, s: words.filter((w) => l.toLowerCase().includes(w)).length }))
      .filter((x) => x.s > 0)
      .sort((x, y) => y.s - x.s)
      .slice(0, 10)
      .map((x) => x.r);
  }
  return refs.map((r) => ({ ref: r, line: byRef.get(r)! }));
}

export const find: Tool = {
  spec: {
    name: "find",
    description:
      "Find elements on the page from a natural-language description (e.g. 'search box', 'blue login button'). Returns up to 10 matches with refs.",
    parameters: obj({ query: { type: "string" }, tabId: TAB_ID }, ["query"]),
  },
  async run(a, ctx) {
    const tabId = await resolveTab(a, ctx);
    const found = await locate(tabId, a.query, ctx);
    return found.length ? found.map((f) => f.line).join("\n") : `No elements found for "${a.query}".`;
  },
};

export { cs };
