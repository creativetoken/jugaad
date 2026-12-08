import type { LLMProvider, ToolSpec } from "../llm/types";

export type ToolResult = string | { text: string; images?: { id: string; dataUrl: string }[] };

export interface Plan {
  domains: string[];
  steps: string[];
}

export interface UI {
  confirmPlan(plan: Plan): Promise<boolean>;
  askPermission(domain: string): Promise<"session" | "always" | "deny">;
  answerStart(): void;
  image(src: string, caption?: string): void;
}

export interface ToolContext {
  llm: LLMProvider;
  vision: boolean;
  signal: AbortSignal;
  ui: UI;
}

export interface Tool {
  spec: ToolSpec;
  run(args: any, ctx: ToolContext): Promise<ToolResult>;
}
