import type { ChatResult, LLMProvider, Message, ProviderConfig, ToolSpec } from "./types";

/** Works with any OpenAI-compatible /chat/completions endpoint. */
export class OpenAICompatProvider implements LLMProvider {
  constructor(private cfg: ProviderConfig) {}

  async chat(messages: Message[], tools: ToolSpec[], signal?: AbortSignal): Promise<ChatResult> {
    const body = {
      model: this.cfg.model,
      messages: messages.map((m) => ({
        role: m.role,
        content: m.content,
        tool_call_id: m.tool_call_id,
        tool_calls: m.tool_calls?.map((t) => ({
          id: t.id,
          type: "function",
          function: { name: t.name, arguments: t.arguments },
        })),
      })),
      tools: tools.length
        ? tools.map((t) => ({ type: "function", function: t }))
        : undefined,
    };

    const res = await fetch(`${this.cfg.baseUrl.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(this.cfg.apiKey ? { Authorization: `Bearer ${this.cfg.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) throw new Error(`LLM error ${res.status}: ${await res.text()}`);

    const msg = (await res.json()).choices?.[0]?.message;
    return {
      content: msg?.content ?? null,
      tool_calls: (msg?.tool_calls ?? []).map((t: any) => ({
        id: t.id,
        name: t.function.name,
        arguments: t.function.arguments ?? "{}",
      })),
    };
  }
}
