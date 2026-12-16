import {useCallback, useEffect, useMemo, useRef, useState} from "react";
import {createPortal} from "react-dom";
import {build} from "./slides.ts";
import "./wrapped.css";

type Slide = {bg: string; html: string; label?: string; dark?: boolean; dur?: number};
const DUR = 7000;

// Full-screen story-style recap shown inside the app. Tap right/left (or arrow keys) to move, Esc to close.
export default function WrappedView({data, onClose}: {data: unknown; onClose: () => void}) {
    const slides = useMemo(() => build(data) as Slide[], [data]);
    const [i, setI] = useState(0);
    const [paused, setPaused] = useState(false);
    const [tick, setTick] = useState(0);
    const last = slides.length - 1;
    const go = useCallback((n: number) => { setI(Math.min(Math.max(n, 0), last)); setTick(t => t + 1); }, [last]);
    const closeRef = useRef<HTMLButtonElement>(null);

    const d = slides[i].dur ?? DUR;
    useEffect(() => {
        if (paused || !d || i >= last) return;
        const t = setTimeout(() => go(i + 1), d);
        return () => clearTimeout(t);
    }, [i, tick, paused, d, last, go]);

    useEffect(() => {
        closeRef.current?.focus();
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") { e.preventDefault(); onClose(); }
            else if (e.key === "ArrowRight" || e.key === " ") { e.preventDefault(); go(i + 1); }
            else if (e.key === "ArrowLeft") { e.preventDefault(); go(i - 1); }
        };
        window.addEventListener("keydown", onKey, true);
        return () => window.removeEventListener("keydown", onKey, true);
    }, [i, go, onClose]);

    return createPortal(<div className="ttw" role="dialog" aria-modal="true" aria-label="2026 Wrapped">
        <div className={`deck${slides[i].dark ? " dark" : ""}${paused ? " paused" : ""}`} style={{"--dur": `${d || 1e9}ms`} as React.CSSProperties}>
            <div className="bars">{slides.map((_, k) =>
                <i key={k === i ? `on-${tick}` : k} className={k < i ? "done" : k === i ? "on" : ""}><b/></i>)}</div>
            <div className="topline"><span>{slides[i].label || ""}</span>
                <span><button onClick={() => setPaused(p => !p)} aria-label={paused ? "Play" : "Pause"}>{paused ? "▶" : "❚❚"}</button></span></div>
            <div onClick={e => { if ((e.target as HTMLElement).closest("[data-replay]")) go(0); }}>
                {slides.map((s, k) => <section key={k} className={`slide${s.dark ? " dark" : ""}${k === i ? " on" : ""}`}
                    style={{background: s.bg}} dangerouslySetInnerHTML={{__html: s.html}}/>)}
            </div>
            {i < last ? <>
                <div className="tapl" aria-label="Previous" onClick={() => go(i - 1)}/>
                <div className="tapr" aria-label="Next" onClick={() => go(i + 1)}/>
            </> : <div className="tapl" aria-label="Previous" onClick={() => go(i - 1)}/>}
        </div>
        <button ref={closeRef} className="close" onClick={onClose} aria-label="Close Wrapped">✕</button>
    </div>, document.body);
}
