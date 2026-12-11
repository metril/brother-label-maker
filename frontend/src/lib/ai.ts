import type { SettingRow } from "../api/types";

export const AI_PROVIDERS = [
  { value: "anthropic", label: "Claude (Anthropic)", keyField: "anthropic_api_key" },
  { value: "openai", label: "OpenAI", keyField: "openai_api_key" },
  { value: "gemini", label: "Gemini", keyField: "gemini_api_key" },
  { value: "ollama", label: "Ollama", keyField: null },
  { value: "openai_compat", label: "OpenAI-compatible server", keyField: null },
] as const;

function row(rows: SettingRow[], key: string): SettingRow | undefined {
  return rows.find((r) => r.key === key);
}

/** True when AI is switched on and the chosen provider has what it needs
 * (key for cloud providers, base URL for an OpenAI-compatible server) and a
 * model. The UI hides every AI button otherwise. */
export function isAiAvailable(rows: SettingRow[]): boolean {
  if (row(rows, "ai_enabled")?.value !== true) return false;
  const provider = row(rows, "ai_provider")?.value;
  const model = row(rows, "ai_model")?.value;
  if (typeof provider !== "string" || typeof model !== "string" || model === "") return false;
  const def = AI_PROVIDERS.find((p) => p.value === provider);
  if (!def) return false;
  if (def.keyField) return row(rows, def.keyField)?.set === true;
  if (provider === "openai_compat") return typeof row(rows, "openai_compat_base_url")?.value === "string";
  return true;
}
