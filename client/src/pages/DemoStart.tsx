import { useEffect, useRef, useState } from "react";
import { useLocation } from "wouter";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/lib/auth";
import { useTranslation } from "@/i18n/i18n";
import { apiRequest } from "@/lib/queryClient";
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
  const [failed, setFailed] = useState(false);
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const params = new URLSearchParams(window.location.search);
    const token = params.get("k") || "";
    const raw = params.get("lang");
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
      .catch(() => setFailed(true));
  }, []);

  return (
    <div className="flex flex-1 items-center justify-center py-24 text-3xl">
      {failed ? <p className="px-6 text-center text-base font-bold text-white">Demo link ni veljaven.</p> : <span className="animate-pulse">💗</span>}
    </div>
  );
}
