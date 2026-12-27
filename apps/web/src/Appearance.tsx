import { useRef, useSyncExternalStore } from "react";
import { Check, Palette, X } from "lucide-react";

const themes = [
  { id: "linear", label: "序列", note: "浅蓝 · 侧栏导航" },
  { id: "folio", label: "手记", note: "暖白 · 纸张排版" },
  { id: "pulse", label: "声场", note: "深色 · 薄荷波形" }
] as const;
type Theme = typeof themes[number]["id"];
const key = "interviewall.appearance";
const listeners = new Set<() => void>();
let current: Theme = "linear";

function applyTheme(id: string | null) {
  current = themes.find(item => item.id === id)?.id ?? "linear";
  document.documentElement.dataset.theme = current;
  listeners.forEach(listener => listener());
}

if (typeof document !== "undefined") {
  try { applyTheme(window.localStorage.getItem(key)); }
  catch { applyTheme(null); }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useTheme() {
  return useSyncExternalStore(subscribe, () => current, () => "linear" as const);
}

export function Appearance() {
  const active = useTheme();
  const dialog = useRef<HTMLDialogElement>(null);
  return <>
    <button className="rail-item" onClick={() => dialog.current?.showModal()}>
      <Palette size={18} />外观风格
    </button>
    <dialog className="appearance" ref={dialog} aria-labelledby="appearance-title">
      <div className="appearance-heading">
        <h2 id="appearance-title">外观风格</h2>
        <button aria-label="关闭外观设置" onClick={() => dialog.current?.close()}><X size={20}/></button>
      </div>
      {themes.map(({id, label, note}) =>
        <button key={id} aria-pressed={active === id} aria-label={label}
          onClick={() => {
            applyTheme(id);
            try { localStorage.setItem(key, id); } catch { /* Session only */ }
            dialog.current?.close();
          }}>
          <span className={`swatch swatch-${id}`} aria-hidden="true" />
          <span>{label}<small>{note}</small></span>
          {active === id && <Check size={18} aria-label="当前风格" />}
        </button>
      )}
    </dialog>
  </>;
}
