/**
 * Picks a font: the built-in choices first, then every font installed on
 * this computer, grouped by kind. Type a letter to jump, as in any menu.
 */
import { useQuery } from "@tanstack/react-query";
import { systemFonts } from "../lib/api";
import { FONT_OPTIONS, SYSTEM_PREFIX, systemFontId, type SystemFont } from "../lib/editorFont";

const GROUPS: { kind: SystemFont["kind"]; label: string }[] = [
  { kind: "serif", label: "Serif" },
  { kind: "sans", label: "Sans serif" },
  { kind: "mono", label: "Monospaced" },
  { kind: "other", label: "Other" },
];

export default function FontSelect({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const { data: fonts = [] } = useQuery({ queryKey: ["system-fonts"], queryFn: systemFonts, staleTime: Infinity });
  // A picked font that isn't installed (any more) still shows as picked.
  const missing =
    value.startsWith(SYSTEM_PREFIX) && fonts.length > 0 && !fonts.some((f) => systemFontId(f.name) === value)
      ? value.slice(SYSTEM_PREFIX.length)
      : null;
  return (
    <select
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="field min-w-0 flex-1 px-2 py-1.5 text-[13px]"
    >
      <optgroup label="Recommended">
        {FONT_OPTIONS.map((f) => (
          <option key={f.id} value={f.id}>
            {f.label} ({f.kind})
          </option>
        ))}
      </optgroup>
      {missing && (
        <option value={value}>{missing} (not installed)</option>
      )}
      {/* Until the list arrives, keep a picked installed font selectable. */}
      {fonts.length === 0 && value.startsWith(SYSTEM_PREFIX) && (
        <option value={value}>{value.slice(SYSTEM_PREFIX.length)}</option>
      )}
      {GROUPS.map(({ kind, label }) => {
        const group = fonts.filter((f) => f.kind === kind);
        return group.length === 0 ? null : (
          <optgroup key={kind} label={`${label} — installed`}>
            {group.map((f) => (
              <option key={f.name} value={systemFontId(f.name)}>
                {f.name}
              </option>
            ))}
          </optgroup>
        );
      })}
    </select>
  );
}
