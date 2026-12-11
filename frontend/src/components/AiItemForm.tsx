import { useMemo, useState } from "react";
import type { FormEvent } from "react";
import type { AiSuggestion, HomeboxNamedRef, HomeboxTreeItem } from "../api/types";
import { useHomeboxTree } from "../hooks/useHomeboxTree";
import { HomeboxLocationTree } from "./HomeboxLocationTree";

export interface ItemFormValues {
  name: string;
  description: string;
  manufacturer: string;
  model_number: string;
  quantity: number;
  tag_ids: string[];
}

interface AiItemFormProps {
  /** "new": create a fresh item (needs a location). "fill": update an existing one. */
  mode: "new" | "fill";
  suggestion: AiSuggestion;
  /** Existing item's values ("fill" mode). Non-empty ones are kept by default. */
  current?: ItemFormValues;
  tags: HomeboxNamedRef[];
  saving: boolean;
  error: string | null;
  onSave: (values: ItemFormValues, parentId: string | null) => void;
  onCancel: () => void;
}

const primaryBtn =
  "flex min-h-14 w-full items-center justify-center rounded-xl bg-amber-500 px-5 text-[17px] font-semibold text-on-accent transition active:scale-[0.98] active:bg-amber-300 disabled:opacity-50";
const secondaryBtn =
  "flex min-h-14 w-full items-center justify-center rounded-xl border border-deck-600 bg-deck-800 px-5 text-[16px] font-medium text-deck-200 transition active:scale-[0.98] active:bg-deck-700 disabled:opacity-50";
const inputCls =
  "min-h-12 w-full select-text rounded-xl border border-deck-600 bg-deck-800 px-3 text-[16px] text-deck-200 placeholder:text-deck-400";

type TextField = "name" | "description" | "manufacturer" | "model_number";
const TEXT_FIELDS: { key: TextField; label: string }[] = [
  { key: "name", label: "Name" },
  { key: "description", label: "Description" },
  { key: "manufacturer", label: "Manufacturer" },
  { key: "model_number", label: "Model" },
];

function initialValues(mode: "new" | "fill", s: AiSuggestion, current?: ItemFormValues): ItemFormValues {
  const suggested: ItemFormValues = {
    name: s.name,
    description: s.description,
    manufacturer: s.manufacturer,
    model_number: s.model_number,
    quantity: Math.max(1, s.quantity),
    tag_ids: s.tag_ids,
  };
  if (mode === "new" || !current) return suggested;
  // Existing item: keep what is already filled in, fill only the gaps.
  const keep = (cur: string, sug: string) => (cur.trim() !== "" ? cur : sug);
  return {
    name: keep(current.name, suggested.name),
    description: keep(current.description, suggested.description),
    manufacturer: keep(current.manufacturer, suggested.manufacturer),
    model_number: keep(current.model_number, suggested.model_number),
    quantity: current.quantity > 0 ? current.quantity : suggested.quantity,
    tag_ids: Array.from(new Set([...current.tag_ids, ...suggested.tag_ids])),
  };
}

/** Review form for an AI suggestion. Nothing is saved until the user presses
 * Save. In "fill" mode each field shows the item's current value beside the
 * suggestion and keeps the current value unless the user opts in. */
export function AiItemForm({ mode, suggestion, current, tags, saving, error, onSave, onCancel }: AiItemFormProps) {
  const [values, setValues] = useState<ItemFormValues>(() => initialValues(mode, suggestion, current));
  const [parent, setParent] = useState<HomeboxTreeItem | null>(null);
  const tree = useHomeboxTree(mode === "new");
  const suggested = useMemo(() => initialValues("new", suggestion), [suggestion]);

  const needsLocation = mode === "new" && parent === null;
  const canSave = values.name.trim() !== "" && !needsLocation && !saving;

  function set<K extends keyof ItemFormValues>(key: K, value: ItemFormValues[K]) {
    setValues((v) => ({ ...v, [key]: value }));
  }

  function toggleTag(id: string) {
    set("tag_ids", values.tag_ids.includes(id) ? values.tag_ids.filter((t) => t !== id) : [...values.tag_ids, id]);
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    if (canSave) onSave({ ...values, name: values.name.trim() }, parent?.id ?? null);
  }

  return (
    <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
      <h1 className="text-[20px] font-semibold">{mode === "new" ? "New item" : "Fill in details"}</h1>
      {suggestion.notes && <p className="rounded-xl bg-deck-900 px-3 py-2 text-[14px] text-deck-400">AI note: {suggestion.notes}</p>}

      {TEXT_FIELDS.map(({ key, label }) => {
        const cur = current?.[key] ?? "";
        const differs = mode === "fill" && cur.trim() !== "" && suggested[key] !== "" && suggested[key] !== cur;
        return (
          <div key={key} className="flex flex-col gap-1">
            <label htmlFor={`ai-${key}`} className="text-[14px] text-deck-400">
              {label}
            </label>
            <input id={`ai-${key}`} className={inputCls} value={values[key]} onChange={(e) => set(key, e.target.value)} />
            {differs && (
              <div className="flex items-center justify-between gap-2 text-[13px] text-deck-400">
                <span>
                  Suggested: <span className="text-deck-200">{suggested[key]}</span>
                </span>
                <button
                  type="button"
                  className="font-semibold text-amber-300 underline"
                  aria-label={`Use suggested ${label.toLowerCase()}`}
                  onClick={() => set(key, suggested[key])}
                >
                  Use
                </button>
              </div>
            )}
          </div>
        );
      })}

      <div className="flex flex-col gap-1">
        <label htmlFor="ai-quantity" className="text-[14px] text-deck-400">
          Quantity
        </label>
        <input
          id="ai-quantity"
          type="number"
          min={0}
          inputMode="numeric"
          className={inputCls}
          value={values.quantity}
          onChange={(e) => set("quantity", Math.max(0, Math.floor(Number(e.target.value) || 0)))}
        />
      </div>

      <fieldset className="flex flex-col gap-2">
        <legend className="text-[14px] text-deck-400">Tags</legend>
        {tags.length === 0 ? (
          <p className="text-[14px] text-deck-400">No tags in HomeBox.</p>
        ) : (
          <div className="flex flex-wrap gap-2">
            {tags.map((t) => {
              const on = values.tag_ids.includes(t.id);
              return (
                <button
                  key={t.id}
                  type="button"
                  role="checkbox"
                  aria-checked={on}
                  onClick={() => toggleTag(t.id)}
                  className={`min-h-10 rounded-full border px-4 text-[14px] ${on ? "border-amber-500 bg-amber-500/20 text-amber-300" : "border-deck-600 bg-deck-800 text-deck-200"}`}
                >
                  {t.name}
                </button>
              );
            })}
          </div>
        )}
      </fieldset>

      {mode === "new" && (
        <fieldset className="flex flex-col gap-2">
          <legend className="text-[14px] text-deck-400">Location</legend>
          <div className="max-h-48 overflow-y-auto rounded-xl border border-deck-600 bg-deck-900 p-2">
            {tree.isPending ? (
              <p className="text-[14px] text-deck-400">Loading locations…</p>
            ) : tree.isError ? (
              <p role="alert" className="text-[14px] text-deck-400">
                Could not load locations.
              </p>
            ) : (
              <HomeboxLocationTree nodes={tree.data ?? []} selectedId={parent?.id ?? null} onSelect={setParent} />
            )}
          </div>
          <p className="text-[13px] text-deck-400">{parent ? `Location: ${parent.name}` : "Choose a location to save into."}</p>
        </fieldset>
      )}

      {error && (
        <p role="alert" className="rounded-xl border border-rust-500 bg-deck-800 px-4 py-3 text-[15px]">
          {error}
        </p>
      )}
      <div className="mt-2 flex gap-3">
        <button type="button" className={secondaryBtn} onClick={onCancel} disabled={saving}>
          Cancel
        </button>
        <button type="submit" className={primaryBtn} disabled={!canSave}>
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
    </form>
  );
}
