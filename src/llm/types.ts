export type Role = "system" | "user" | "assistant" | "tool";

export interface ToolCall {
  id: string;
  name: string;
  arguments: string; // raw JSON string
}

export type Part = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

export interface Message {
  role: Role;
  content: string | Part[] | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>; // JSON Schema
}

export interface ChatResult {
  content: string | null;
  tool_calls: ToolCall[];
}

/** Provider-neutral interface. Add Anthropic/Gemini-native adapters by implementing this. */
export interface LLMProvider {
  chat(messages: Message[], tools: ToolSpec[], signal?: AbortSignal): Promise<ChatResult>;
}

export interface ProviderConfig {
  baseUrl: string; // e.g. https://api.openai.com/v1, http://localhost:11434/v1, https://openrouter.ai/api/v1
  apiKey: string;
  model: string;
}
