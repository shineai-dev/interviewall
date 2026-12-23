import { useRef, useState } from "react";
import { Check, Palette, X } from "lucide-react";

const themes = [
  { id: "linear", label: "序列", enabled: true },
  { id: "folio", label: "手记", enabled: false },
  { id: "pulse", label: "声场", enabled: false }
] as const;
type Theme = typeof themes[number]["id"];
const key = "interviewall.appearance";

function applyTheme(id: string | null): Theme {
  const theme = themes.find(item => item.enabled && item.id === id) ?? themes[0];
  document.documentElement.dataset.theme = theme.id;
  return theme.id;
}

function loadTheme() {
  try { return applyTheme(localStorage.getItem(key)); }
  catch { return applyTheme(null); }
}

const initialTheme = loadTheme();

export function Appearance() {
  const [active, setActive] = useState<Theme>(initialTheme);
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
      {themes.map(({id, label, enabled}) =>
        <button key={id} disabled={!enabled} aria-pressed={active === id}
          onClick={() => {
            setActive(applyTheme(id));
            try { localStorage.setItem(key, id); } catch { /* Session only */ }
            dialog.current?.close();
          }}>
          <span className={`swatch swatch-${id}`} aria-hidden="true" />
          {label}
          {active === id ? <Check size={18} aria-label="当前风格" /> : !enabled && <small>尚未开放</small>}
        </button>
      )}
    </dialog>
  </>;
}
