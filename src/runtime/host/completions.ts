/**
 * Pi's slash-command argument completions are `AutocompleteItem` objects, not
 * strings: its matcher reads `item.value.startsWith(prefix)`, so a bare string
 * (value undefined) crashes the whole Pi process (issue #254).
 */

import type { AutocompleteItem } from "@earendil-works/pi-tui";

/**
 * Normalise a completion provider's result into Pi's item shape. Strings
 * become `{ value, label }`, item objects pass through (a missing label is filled from value), anything
 * else is dropped; an empty or non-array result is `null` (no suggestions).
 *
 * A single suggestion equal to `typed` is no suggestion either: Pi's popup takes the first Enter to insert it, so
 * a fully typed `/goal pause` would stay in the input line until a second Enter.
 */
export function toAutocompleteItems(values: unknown, typed?: string): AutocompleteItem[] | null {
  if (!Array.isArray(values)) return null;
  const items: AutocompleteItem[] = [];
  for (const v of values) {
    if (typeof v === "string") items.push({ value: v, label: v });
    else if (v !== null && typeof v === "object" && typeof (v as { value?: unknown }).value === "string") {
      const item = v as AutocompleteItem;
      items.push(typeof item.label === "string" ? item : { ...item, label: item.value });
    }
  }
  if (items.length === 1 && items[0]?.value === typed) return null;
  return items.length > 0 ? items : null;
}
