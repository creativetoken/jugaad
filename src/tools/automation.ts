import { getSettings } from "./state";
import type { Tool } from "./types";
import { obj } from "./util";

export const shortcutsList: Tool = {
  spec: { name: "shortcuts_list", description: "List the user's saved shortcuts (reusable workflows).", parameters: obj({}) },
  async run() {
    const s = (await getSettings()).shortcuts;
    return s.length ? s.map((x) => `- ${x.name}: ${x.prompt.slice(0, 120)}`).join("\n") : "No saved shortcuts.";
  },
};

export const shortcutsExecute: Tool = {
  spec: {
    name: "shortcuts_execute",
    description: "Load a saved shortcut by name and follow its instructions.",
    parameters: obj({ name: { type: "string" } }, ["name"]),
  },
  async run(a) {
    const s = (await getSettings()).shortcuts.find((x) => x.name.toLowerCase() === String(a.name).toLowerCase());
    if (!s) throw new Error(`No shortcut named "${a.name}". Use shortcuts_list.`);
    return `Shortcut "${s.name}". Carry out these instructions now:\n${s.prompt}`;
  },
};
