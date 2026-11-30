import { useEffect, useRef, useState } from "react";
import { useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import { useTranslation } from "@/i18n/i18n";
import { ApiError, apiRequest } from "@/lib/queryClient";
import type { Language } from "@/i18n/translations";

// /demo?k=TOKEN&lang=hr — signs this browser in as the demo couple (rebuilt
// fresh on the server each time) and opens Home, with the one-off popups
// (install reminder, advent invite, "connected!" confetti, onboarding)
// marked as already seen so they don't land in a recording.
export default function DemoStart() {
  const { setUser } = useAuth();
  const { setLang } = useTranslation();
  const qc = useQueryClient();
  const [, navigate] = useLocation();
  // "invalid": wrong or missing token. "busy": opened too often, try later.
  // "error": anything else (network, server asleep) — worth a retry.
  const [failed, setFailed] = useState<null | "invalid" | "busy" | "error">(null);
  const [attempt, setAttempt] = useState(0);
  const started = useRef(-1);

  useEffect(() => {
    if (started.current === attempt) return;
    started.current = attempt;
    setFailed(null);
    const params = new URLSearchParams(window.location.search);
    const token = (params.get("k") || "").trim();
    // Links pasted through HTML sometimes arrive with "&amp;lang=".
    const raw = (params.get("lang") || params.get("amp;lang") || "").trim().toLowerCase();
    const lang: Language = raw === "en" || raw === "hr" ? raw : "sl";

    apiRequest<any>("POST", "/api/demo/session", { token, lang })
      .then((user) => {
        try {
          localStorage.setItem("together:onboardingDone", "1");
          localStorage.setItem("together:installReminderLastShown", String(Date.now()));
          localStorage.setItem("together:lastSeenPartnerId", user.partnerId ?? "");
        } catch {
          // No storage: popups may show, the demo still works.
        }
        qc.clear();
        setLang(lang);
        setUser(user);
        navigate("/", { replace: true });
      })
      .catch((err) => {
        const status = err instanceof ApiError ? err.status : 0;
        setFailed(status === 404 ? "invalid" : status === 429 ? "busy" : "error");
      });
  }, [attempt]);

  if (!failed) {
    return (
      <div className="flex flex-1 items-center justify-center py-24 text-3xl">
        <span className="animate-pulse">💗</span>
      </div>
    );
  }
  const message = {
    invalid: "Demo link ni veljaven (napačen ali manjkajoč ključ).",
    busy: "Demo je bil odprt prevečkrat zapored. Poskusi znova čez nekaj minut.",
    error: "Demo se ni naložil. Poskusi znova.",
  }[failed];
  return (
    <div className="mx-6 my-24 flex flex-col items-center gap-4 rounded-2xl bg-white p-6 text-center text-[#2b1d1a] shadow">
      <p className="text-base font-bold">{message}</p>
      {failed !== "invalid" && (
        <button className="rounded-full bg-primary px-5 py-2 font-bold text-primary-foreground" onClick={() => setAttempt((n) => n + 1)}>
          Poskusi znova
        </button>
      )}
    </div>
  );
}
