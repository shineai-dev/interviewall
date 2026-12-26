import { memo, useId } from "react";
import { useTheme } from "./Appearance.js";

// A decorative mesh, independent of the microphone. Compute its geometry once.
const ribbons = [
  (x:number,t:number) => .48*Math.sin(11*x-3*t+1.6)+.32*Math.sin(17*x-2*t+2.6),
  (x:number,t:number) => .72*Math.sin(12*x-1.9*t+.4)+.34*Math.sin(20*x+1.9*t-1),
  (x:number,t:number) => .82*Math.sin(13*x+2.3*t-1.6)+.21*Math.sin(25*x-1.3*t+2),
  (x:number,t:number) => .75*Math.sin(14*x-1.7*t-.95)+.23*Math.sin(23*x-2*t+.7)
];

function pathFor(formula: typeof ribbons[number]) {
  const gaussian = (x:number) => Math.exp(-x*x);
  const lines:string[] = [];
  for (let row=0; row<32; row++) {
    const t = row/31-.5;
    let line = "";
    for (let i=0;i<=180;i++) {
      const x=i/180;
      const envelope=.065+.29*gaussian((x-.275)/.096)+.96*gaussian((x-.565)/.186)+.53*gaussian((x-.77)/.095);
      const y=130+98*envelope*formula(x,t+.16*Math.sin(4*x));
      line += (i ? "L" : "M") + i*5 + " " + y.toFixed(1);
    }
    lines.push(line);
  }
  return lines.join("");
}

let paths:string[] | undefined;
export const SoundWave = memo(function SoundWave({className}:{className?:string}) {
  const id = useId().replace(/:/g,"");
  const theme = useTheme();
  if (theme !== "pulse") return null;
  paths ??= ribbons.map(pathFor);
  return <svg aria-hidden="true" className={className} viewBox="0 0 900 260" preserveAspectRatio="none" fill="none">
    <defs>
      <pattern id={id+"dots"} width="18" height="18" patternUnits="userSpaceOnUse">
        <circle cx="1" cy="1" r=".9" fill="#87ccc0" opacity=".22"/>
      </pattern>
      {["#28eecc","#35ddfa","#71f9bd","#37f4ac"].map((color,i)=>
        <linearGradient id={id+i} key={color} x1="0" x2="1">
          <stop stopColor={color} stopOpacity="0"/>
          <stop offset=".5" stopColor={color} stopOpacity=".88"/>
          <stop offset=".73" stopColor={color} stopOpacity=".7"/>
          <stop offset="1" stopColor={color} stopOpacity=".07"/>
        </linearGradient>)}
    </defs>
    <rect width="900" height="260" fill={`url(#${id}dots)`}/>
    <path d="M0 130 H900" stroke="#51998c" strokeDasharray="3 6" opacity=".6"/>
    {paths.map((path,i)=><path key={i} className="sound-ribbon" d={path}
      opacity={[.46,.52,.81,.65][i]} stroke={`url(#${id+i})`} strokeWidth=".78"/>)}
  </svg>;
});
