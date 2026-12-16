import {lazy, Suspense, useEffect, useState} from "react";
import {createPortal} from "react-dom";

// Demo only: invites the visitor to open the 2026 Wrapped recap until they have opened it once.
export const WRAPPED_OPENED_KEY = "time-tracker:wrapped-2026-opened";
const WrappedView = lazy(() => import("./Wrapped/WrappedView.tsx"));

function opened(): boolean {
    try { return localStorage.getItem(WRAPPED_OPENED_KEY) === "1"; } catch { return true; }
}

export default function WrappedPrompt() {
    const [prompt, setPrompt] = useState(() => import.meta.env.VITE_DEMO === "true" && !opened());
    const [data, setData] = useState<unknown>(null);
    const [loading, setLoading] = useState(false);

    useEffect(() => {
        if (!loading) return;
        let live = true;
        // Only the web demo bundles sample data; the desktop build drops this branch.
        if (import.meta.env.VITE_DEMO === "true") import("../../demo/wrapped-data.json").then(m => { if (live) { setData(m.default); setLoading(false); } });
        return () => { live = false; };
    }, [loading]);

    const openWrapped = () => {
        try { localStorage.setItem(WRAPPED_OPENED_KEY, "1"); } catch { /* It still opens. */ }
        setPrompt(false);
        setLoading(true);
    };

    if (data) return <Suspense fallback={null}><WrappedView data={data} onClose={() => setData(null)}/></Suspense>;
    if (!prompt) return null;
    return createPortal(<aside aria-label="2026 Wrapped"
        className="fixed bottom-5 right-5 z-[350] w-80 overflow-hidden rounded-xl border border-gray-700 bg-gray-950 text-white shadow-2xl">
        <div className="h-1.5 bg-gradient-to-r from-[#2eff89] via-[#fff700] to-[#ec4899]"/>
        <div className="flex items-start gap-3 p-4">
            <div className="min-w-0 flex-1">
                <h2 className="text-base font-semibold">Hey, check out your 2026 Wrapped</h2>
                <p className="mt-1 text-sm text-gray-300">Your top game, show, song and more from this year.</p>
                <button onClick={openWrapped}
                    className="mt-3 inline-block rounded-lg bg-sky-600 px-4 py-2 text-sm font-medium hover:bg-sky-500">Open Wrapped</button>
            </div>
            <button onClick={() => setPrompt(false)} aria-label="Not now"
                className="-mr-1 -mt-1 rounded-md p-1.5 text-gray-400 hover:bg-gray-800 hover:text-white">✕</button>
        </div>
    </aside>, document.body);
}
