import { useEffect, useReducer, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Bell } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@/i18n/i18n";
import { useAuth } from "@/lib/auth";
import { apiRequest } from "@/lib/queryClient";
import { subscribeToPush, syncPushSubscription } from "@/hooks/use-push";
import { isNewConnection, CELEBRATION_DONE_EVENT } from "@/lib/celebration";
import type { User } from "@shared/schema";

const PROMPT_KEY = "together:notifPrompt";
const LEGACY_DISMISSED_KEY = "together:notifPromptShown";
const SYNCED_KEY = "together:pushSynced";
// "Maybe later" used to mean never again — most users said it once and
// then had no notifications at all. Now it comes back a few days later,
// at most MAX_ASKS times in total.
const MAX_ASKS = 3;
const ASK_GAP_MS = 3 * 24 * 60 * 60 * 1000;

type PromptState = { count: number; lastAt: number };

function readPromptState(): PromptState {
  try {
    const raw = localStorage.getItem(PROMPT_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    /* corrupt value: start over */
  }
  // Dismissed under the old one-time rule: counts as one ask, due again now.
  if (localStorage.getItem(LEGACY_DISMISSED_KEY)) return { count: 1, lastAt: 0 };
  return { count: 0, lastAt: 0 };
}

function writePromptState(state: PromptState) {
  localStorage.setItem(PROMPT_KEY, JSON.stringify(state));
}

const markAsked = () => writePromptState({ count: readPromptState().count + 1, lastAt: Date.now() });
const markDone = () => writePromptState({ count: MAX_ASKS, lastAt: Date.now() });

export function NotificationOptInDialog() {
  const { t } = useTranslation();
  const { user, setUser } = useAuth();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [celebrationsDone, bumpCelebrationsDone] = useReducer((n: number) => n + 1, 0);

  useEffect(() => {
    window.addEventListener(CELEBRATION_DONE_EVENT, bumpCelebrationsDone);
    return () => window.removeEventListener(CELEBRATION_DONE_EVENT, bumpCelebrationsDone);
  }, []);

  useEffect(() => {
    if (!user?.partnerId) return;
    // The connection celebration is on screen right now — two modals at
    // once leave the lower one unclickable, so ask once it's dismissed.
    if (isNewConnection(user.partnerId)) return;
    // Already allowed or blocked in the browser: nothing to ask. (Without the
    // API at all — iPhone Safari before installing — the installed app has
    // its own storage and asks there.)
    if (!("Notification" in window) || Notification.permission !== "default") return;
    const state = readPromptState();
    if (state.count >= MAX_ASKS || Date.now() - state.lastAt < ASK_GAP_MS) return;
    setOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.partnerId, celebrationsDone]);

  useEffect(() => {
    if (!user || !user.notificationsEnabled) return;
    if (sessionStorage.getItem(SYNCED_KEY) === user.id) return;
    sessionStorage.setItem(SYNCED_KEY, user.id);
    syncPushSubscription(user.id);
  }, [user?.id, user?.notificationsEnabled]);

  const mutation = useMutation({
    mutationFn: async () => {
      const ok = await subscribeToPush(user!.id);
      if (ok) return apiRequest<User>("PATCH", `/api/users/${user!.id}`, { notificationsEnabled: true });
      return null;
    },
    onSuccess: (updated) => {
      if (updated) setUser(updated);
      qc.invalidateQueries({ queryKey: ["/api/home", user!.id] });
      // Allowed, or the browser's own prompt was declined: either way the
      // choice is now the browser's, so stop asking.
      markDone();
      setOpen(false);
    },
    onError: () => {
      markAsked();
      setOpen(false);
    },
  });

  const dismiss = () => {
    markAsked();
    setOpen(false);
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !o && dismiss()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Bell className="h-5 w-5 text-primary" /> {t("profile.notifications")}
          </DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">{t("home.notifPromptBody")}</p>
        <DialogFooter>
          <Button variant="ghost" onClick={dismiss}>
            {t("home.notifPromptLater")}
          </Button>
          <Button disabled={mutation.isPending} onClick={() => mutation.mutate()}>
            {t("home.notifPromptEnable")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
