import { Link, useLocation } from "wouter";
import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Heart, Flame, Settings, Trophy, MessageCircle, CalendarHeart, ChevronRight, Check, X, PartyPopper, Share2 } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ReactionBar } from "@/components/ReactionBar";
import { LoadError } from "@/components/LoadError";
import { AdventCard } from "@/components/AdventCard";
import { NotificationOptInDialog } from "@/components/NotificationOptInDialog";
import { ShareStoryButton } from "@/components/ShareStoryButton";
import { LoveJarCard } from "@/components/LoveJarCard";
import { heartPing, unlockAudio } from "@/lib/celebrate";
import { useTranslation } from "@/i18n/i18n";
import { useAuth } from "@/lib/auth";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { shareInvite } from "@/lib/shareInvite";
import { bcp47 } from "@/lib/locale";
import { categoryLabel } from "@/lib/dateIdeaFormat";
import { cn } from "@/lib/utils";
import { MOOD_LEVELS, GAMES, GAME_SLUGS, type GameSlug } from "@shared/schema";

type HomeData = {
  user: any;
  partner: any | null;
  streak: number;
  myMood: any | null;
  partnerMood: any | null;
  question: any | null;
  myAnswer: any | null;
  challenge: any | null;
  challengeAccepted: boolean;
  challengeCompleted: boolean;
  upcomingDates: any[];
  pendingMilestone: { id: number; type: string; value: number } | null;
  loveTaps: LoveTaps | null;
  quiz: { mine: boolean; partner: boolean };
};

type LoveTaps = { sentToday: number; receivedToday: number; lastReceived: { id: number; createdAt: string } | null };

// Same product + discount code used in the Temptico catalog date-idea,
// tagged with a separate utm_campaign so Shopify/analytics can tell
// milestone-driven clicks apart from date-idea browsing.
const TEMPTICO_MILESTONE_URL =
  "https://www.temptico.com/products/temptico_tablica?utm_source=together_app&utm_medium=in_app&utm_campaign=milestone&discount=TOGETHER10";

export default function Home() {
  const { user } = useAuth();
  const { t } = useTranslation();

  const { data, isLoading, isError, error, refetch } = useQuery<HomeData>({
    queryKey: ["/api/home", user!.id],
    // Polls so a partner's mood/answer/challenge shows up without a manual
    // refresh — push notifications cover the closed-app case, this covers
    // the tab-already-open case. Once a minute: each poll wakes the Neon
    // database, and a partner's update landing within a minute is plenty.
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
  });

  // Viewing Home counts as having seen the partner's latest mood — clears
  // the BottomNav badge for it. BottomNav doesn't share React state with
  // this component, so a custom event nudges it to re-check localStorage
  // right away instead of waiting for its next query refetch.
  useEffect(() => {
    if (data?.partnerMood) {
      localStorage.setItem("together:lastSeenPartnerMoodId", String(data.partnerMood.id));
      window.dispatchEvent(new Event("together:partnerMoodSeen"));
    }
  }, [data?.partnerMood?.id]);

  if (!data) {
    if (isError && !isLoading) {
      return (
        <div className="px-4 pt-8">
          <LoadError error={error} onRetry={() => void refetch()} />
        </div>
      );
    }
    return (
      <div className="flex flex-1 items-center justify-center py-24 text-3xl animate-pulse">💗</div>
    );
  }

  return (
    <div className="flex flex-col gap-4 px-4 pt-4">
      <HomeHeader data={data} />
      {data.pendingMilestone && <MilestoneCard milestone={data.pendingMilestone} userId={data.user.id} />}
      {!data.partner && <ConnectBanner />}
      {/* Advent first: the season's main event (and its join banner) sits at the top. */}
      <AdventCard />
      <TodayCard data={data} />
      {!data.quiz.mine && <QuizCard data={data} />}
      {data.partner && <LoveTapCard data={data} />}
      {data.partner && <LoveJarCard userId={data.user.id} partnerName={data.partner.name} />}
      <GamesRow userId={data.user.id} />
      {data.quiz.mine && <QuizCard data={data} />}
      <UpcomingDatesCard dates={data.upcomingDates} />
      <NotificationOptInDialog />
    </div>
  );
}

function HomeHeader({ data }: { data: HomeData }) {
  const { t } = useTranslation();
  return (
    <div className="flex items-center justify-between rounded-3xl bg-together-warm p-4 text-white shadow-md">
      <div>
        <p className="text-lg font-extrabold">{data.user.name}</p>
        <div className="flex items-center gap-1.5 text-xs font-semibold text-white/90">
          <Heart className={`h-3.5 w-3.5 ${data.partner ? "fill-white" : ""}`} />
          {data.partner ? t("home.connected") : t("home.notConnected")}
        </div>
      </div>
      <div className="flex items-center gap-3">
        <div className="flex items-center gap-1 rounded-full bg-white/25 px-3 py-1.5 text-sm font-extrabold">
          <Flame className="h-4 w-4" />
          {data.streak}
        </div>
        <Link href="/profile" className="rounded-full bg-white/25 p-2" aria-label={t("common.settings")}>
          <Settings className="h-5 w-5" />
        </Link>
      </div>
    </div>
  );
}

function MilestoneCard({ milestone, userId }: { milestone: { id: number; value: number }; userId: string }) {
  const { t } = useTranslation();
  const qc = useQueryClient();

  const dismissMutation = useMutation({
    mutationFn: () => apiRequest("PATCH", `/api/milestones/${milestone.id}/dismiss`, { userId }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["/api/home", userId] }),
  });

  return (
    <Card className="border-none bg-together-warm text-white shadow-md">
      <CardContent className="flex flex-col gap-3 py-4">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2">
            <PartyPopper className="h-5 w-5 shrink-0" />
            <p className="text-lg font-extrabold">
              {milestone.value} {t("home.days")} {t("home.milestoneInARow")} 🎉
            </p>
          </div>
          <button
            onClick={() => dismissMutation.mutate()}
            aria-label={t("common.close")}
            className="shrink-0 rounded-full bg-white/25 p-1"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <p className="text-sm text-white/90">{t("home.milestoneBody")}</p>
        <ShareStoryButton
          variant="secondary"
          className="self-start bg-white/20 text-white hover:bg-white/30"
          card={{
            emoji: "🔥",
            kicker: t("share.streakKicker"),
            title: `${milestone.value} ${t("home.days")} ${t("home.milestoneInARow")}`,
            subtitle: t("share.streakSub"),
          }}
        />
        <Button
          asChild
          variant="secondary"
          className="self-start bg-white text-primary hover:bg-white/90"
          onClick={() => {
            apiRequest("POST", "/api/track/temptico-click", { userId, source: "milestone" }).catch(() => {});
            dismissMutation.mutate();
          }}
        >
          <a href={TEMPTICO_MILESTONE_URL} target="_blank" rel="noopener noreferrer">
            {t("home.milestoneCta")}
          </a>
        </Button>
      </CardContent>
    </Card>
  );
}

const SEEN_TAP_KEY = "together:lastSeenLoveTapId";

function storeGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storeSet(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // No storage: the heart just shows again next time.
  }
}

// "Thinking of you": one tap sends the partner a heart and a push. A heart
// that arrived since the last visit floats up on its own.
function LoveTapCard({ data }: { data: HomeData }) {
  const { t, lang } = useTranslation();
  const qc = useQueryClient();
  const userId = data.user.id;
  const taps = data.loveTaps;
  const partnerName = data.partner.name;
  const [hearts, setHearts] = useState<{ id: number; x: number; d: number }[]>([]);
  const [fresh, setFresh] = useState(false);

  const burst = () => {
    const base = Date.now();
    const next = Array.from({ length: 9 }, (_, i) => ({ id: base + i, x: Math.round((Math.random() - 0.5) * 160), d: i * 70 }));
    setHearts((h) => [...h, ...next]);
    setTimeout(() => setHearts((h) => h.filter((x) => x.id < base || x.id > base + 8)), 1900);
  };

  const lastId = taps?.lastReceived?.id;
  useEffect(() => {
    if (!lastId) return;
    if (storeGet(SEEN_TAP_KEY) !== String(lastId)) {
      setFresh(true);
      burst();
      storeSet(SEEN_TAP_KEY, String(lastId));
    }
  }, [lastId]);

  const send = useMutation({
    mutationFn: () => apiRequest<LoveTaps>("POST", "/api/love-tap", { userId }),
    onSuccess: (summary) => qc.setQueryData<HomeData>(["/api/home", userId], (old) => (old ? { ...old, loveTaps: summary } : old)),
  });

  const tap = () => {
    unlockAudio();
    heartPing();
    navigator.vibrate?.(30);
    burst();
    send.mutate();
  };

  const last = taps?.lastReceived ? new Date(taps.lastReceived.createdAt) : null;
  const lastLabel = last
    ? last.toDateString() === new Date().toDateString()
      ? last.toLocaleTimeString(bcp47(lang), { hour: "2-digit", minute: "2-digit" })
      : last.toLocaleDateString(bcp47(lang), { day: "numeric", month: "long" })
    : null;

  return (
    <Card className={cn("relative overflow-visible", fresh && "ring-2 ring-primary/50")}>
      <CardContent className="flex items-center gap-4 py-4">
        <div className="min-w-0 flex-1">
          <p className="font-extrabold">{t("love.title")}</p>
          {last && (taps!.receivedToday > 0 || fresh) ? (
            <p className="text-sm font-semibold text-primary">
              {t("love.received").replace("{name}", partnerName)} · {lastLabel}
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">{t("love.hint").replace("{name}", partnerName)}</p>
          )}
          {taps && (taps.sentToday > 0 || taps.receivedToday > 0) && (
            <p className="mt-1 text-xs text-muted-foreground">
              {t("love.today").replace("{sent}", String(taps.sentToday)).replace("{received}", String(taps.receivedToday))}
            </p>
          )}
        </div>
        <div className="relative">
          <button
            onClick={tap}
            aria-label={t("love.button")}
            className="love-tap-button flex h-16 w-16 items-center justify-center rounded-full bg-primary text-white shadow-lg transition-transform active:scale-90"
          >
            <Heart className="h-8 w-8 fill-current" />
          </button>
          {hearts.map((h) => (
            <span
              key={h.id}
              aria-hidden
              className="love-float pointer-events-none absolute left-1/2 top-1/2 text-2xl"
              style={{ ["--x" as string]: `${h.x}px`, animationDelay: `${h.d}ms` }}
            >
              💗
            </span>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}

// The couple quiz: a big invitation until you've taken it, then a small
// link to the result (or to "waiting for your partner").
function QuizCard({ data }: { data: HomeData }) {
  const { t } = useTranslation();
  const partnerName = data.partner?.name;
  if (!data.quiz.mine) {
    return (
      <Link href="/quiz">
        <Card className="border-none bg-gradient-to-br from-pink-500 to-rose-600 text-white shadow-md">
          <CardContent className="flex items-center gap-4 py-5">
            <span className="text-5xl">💑</span>
            <div className="min-w-0 flex-1">
              <p className="text-lg font-extrabold leading-tight">{t("quiz.title")}</p>
              <p className="text-sm text-white/90">
                {data.quiz.partner && partnerName ? t("quiz.partnerDone").replace("{name}", partnerName) : t("quiz.homeBody")}
              </p>
              <span className="mt-2 inline-block rounded-full bg-white px-4 py-1.5 text-sm font-extrabold text-rose-600">
                {t("quiz.start")}
              </span>
            </div>
          </CardContent>
        </Card>
      </Link>
    );
  }
  const waiting = !!partnerName && !data.quiz.partner;
  return (
    <Link href="/quiz">
      <Card>
        <CardContent className="flex items-center gap-3 py-3">
          <span className="text-2xl">💑</span>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-extrabold">{t("quiz.title")}</p>
            <p className="text-xs text-muted-foreground">
              {waiting ? t("quiz.waitingTitle").replace("{name}", partnerName!) : partnerName ? t("quiz.seeResult") : t("quiz.seeYourType")}
            </p>
          </div>
          <ChevronRight className="h-4 w-4 text-muted-foreground" />
        </CardContent>
      </Card>
    </Link>
  );
}

// Most people who sign up alone never come back, so the banner sends the
// invite straight from Home (share sheet → WhatsApp etc.) instead of only
// linking to the Connect page.
function ConnectBanner() {
  const { t } = useTranslation();
  const { user } = useAuth();
  const { toast } = useToast();
  const [, navigate] = useLocation();
  if (!user) return null;
  const share = () =>
    shareInvite({
      connectCode: user.connectCode,
      text: `${user.name} ${t("partner.inviteTitle")} 💕 ${t("partner.inviteDesc")}`,
      onCopied: () => toast({ title: t("partner.copied") }),
      // the Connect page shows the link and QR code to send instead
      onCopyFailed: () => navigate("/connect"),
    });
  return (
    <Card className="border-2 border-dashed border-primary/40 bg-primary/5">
      <CardContent className="space-y-3 py-4">
        <div>
          <p className="font-extrabold text-primary">{t("partner.connectTitle")}</p>
          <p className="text-xs text-muted-foreground">{t("home.connectBannerDesc")}</p>
        </div>
        <Button className="w-full" onClick={share}>
          <Share2 className="mr-2 h-4 w-4" />
          {t("partner.shareInvite")}
        </Button>
        <Link href="/connect" className="block text-center text-xs font-semibold text-primary underline">
          {t("partner.enterCode")}
        </Link>
      </CardContent>
    </Card>
  );
}

// "Today": the three daily rituals in one card — your mood (and your
// partner's), the daily question and the daily challenge. Done ones fold
// into a single line, so the card shrinks as the day gets done.
function TodayCard({ data }: { data: HomeData }) {
  const { t, lang } = useTranslation();
  const { toast } = useToast();
  const qc = useQueryClient();
  const userId = data.user.id;
  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["/api/home", userId] });
    qc.invalidateQueries({ queryKey: ["/api/memories", userId] });
  };

  const mood = useMutation({
    mutationFn: (level: number) => apiRequest("POST", "/api/mood", { userId, level }),
    onSuccess: () => {
      invalidate();
      toast({ title: t("home.moodSubmitted") });
    },
  });
  const accept = useMutation({
    mutationFn: () => apiRequest("POST", "/api/challenge/accept", { userId, challengeId: data.challenge.id }),
    onSuccess: invalidate,
  });
  const complete = useMutation({
    mutationFn: () => apiRequest("POST", "/api/challenge/complete", { userId, challengeId: data.challenge.id }),
    onSuccess: () => {
      invalidate();
      toast({ title: t("home.challengeCompleted") });
    },
  });

  const items = [
    { key: "mood", done: !!data.myMood },
    ...(data.question ? [{ key: "question", done: !!data.myAnswer }] : []),
    ...(data.challenge ? [{ key: "challenge", done: data.challengeCompleted }] : []),
  ];
  const doneCount = items.filter((i) => i.done).length;
  const myLevel = data.myMood ? MOOD_LEVELS.find((m) => m.level === data.myMood.level) : null;
  const partnerLevel = data.partnerMood ? MOOD_LEVELS.find((m) => m.level === data.partnerMood.level) : null;

  return (
    <Card>
      <CardContent className="flex flex-col gap-3 py-4">
        <div className="flex items-center justify-between">
          <p className="text-lg font-extrabold">☀️ {t("today.title")}</p>
          <span className="text-sm font-extrabold text-primary">
            {doneCount === items.length ? t("today.allDone") : `${doneCount}/${items.length}`}
          </span>
        </div>
        <div className="flex gap-1.5" aria-hidden>
          {items.map((i) => (
            <div key={i.key} className={cn("h-2 flex-1 rounded-full", i.done ? "bg-primary" : "bg-muted")} />
          ))}
        </div>

        {/* Mood */}
        <TodayRow done={!!data.myMood} title={data.myMood ? t("today.mood") : t("home.howAreYouToday")}>
          {data.myMood ? (
            <span className="text-2xl" aria-label={t("mood.level" + data.myMood.level)}>
              {myLevel?.emoji}
            </span>
          ) : null}
        </TodayRow>
        {!data.myMood && (
          <div className="-mt-1 flex justify-between gap-1">
            {MOOD_LEVELS.map((m) => (
              <button
                key={m.level}
                disabled={mood.isPending}
                onClick={() => mood.mutate(m.level)}
                className="flex flex-1 flex-col items-center rounded-2xl py-1 text-3xl transition-transform hover:scale-110 active:scale-95 disabled:opacity-50"
                aria-label={t("mood.level" + m.level)}
              >
                {m.emoji}
              </button>
            ))}
          </div>
        )}
        {data.partner && (
          <div className="-mt-1 flex flex-col gap-2 rounded-2xl bg-muted p-3">
            {partnerLevel ? (
              <>
                <div className="flex items-center gap-3">
                  <span className="text-3xl">{partnerLevel.emoji}</span>
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-bold">{data.partner.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {t("home.partnerMoodMessage" + partnerLevel.level)} ·{" "}
                      {new Date(data.partnerMood.createdAt).toLocaleTimeString(bcp47(lang), { hour: "2-digit", minute: "2-digit" })}
                    </p>
                  </div>
                </div>
                <ReactionBar
                  targetType="mood"
                  targetId={data.partnerMood.id}
                  reactions={data.partnerMood.reactions || []}
                  invalidateKeys={[["/api/home", userId]]}
                />
              </>
            ) : (
              <p className="text-xs text-muted-foreground">
                {t("today.partnerNoMood").replace("{name}", data.partner.name)}
              </p>
            )}
          </div>
        )}

        {/* Question */}
        {data.question && (
          <div className="flex flex-col gap-2 border-t border-border pt-3">
            <TodayRow done={!!data.myAnswer} title={t("home.dailyQuestion")}>
              {data.myAnswer && (
                <Link href="/question" className="text-xs font-bold text-primary">
                  {t("today.seeAnswers")} →
                </Link>
              )}
            </TodayRow>
            {!data.myAnswer && (
              <>
                <p className="text-sm font-semibold">{data.question.text}</p>
                <Button asChild size="sm" className="self-start">
                  <Link href="/question">{t("home.answer")}</Link>
                </Button>
              </>
            )}
          </div>
        )}

        {/* Challenge */}
        {data.challenge && (
          <div className="flex flex-col gap-2 border-t border-border pt-3">
            <TodayRow done={data.challengeCompleted} title={t("home.dailyChallenge")}>
              <Badge variant="accent">{t("category." + data.challenge.category)}</Badge>
            </TodayRow>
            {!data.challengeCompleted && (
              <>
                <p className="text-sm font-semibold">{data.challenge.text}</p>
                {data.challengeAccepted ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-full bg-muted px-3 py-1.5 text-xs font-bold text-muted-foreground">
                      {t("home.challengeAccepted")}
                    </span>
                    <Button size="sm" disabled={complete.isPending} onClick={() => complete.mutate()}>
                      {t("home.markChallengeCompleted")}
                    </Button>
                  </div>
                ) : (
                  <Button size="sm" className="self-start" disabled={accept.isPending} onClick={() => accept.mutate()}>
                    {t("home.acceptChallenge")}
                  </Button>
                )}
              </>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function TodayRow({ done, title, children }: { done: boolean; title: string; children?: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2">
      <span
        className={cn(
          "flex h-6 w-6 shrink-0 items-center justify-center rounded-full",
          done ? "bg-primary text-primary-foreground" : "border-2 border-primary/40"
        )}
      >
        {done && <Check className="h-3.5 w-3.5" />}
      </span>
      <p className={cn("flex-1 text-sm font-extrabold", done && "text-muted-foreground")}>{title}</p>
      {children}
    </div>
  );
}

function GamesRow({ userId }: { userId: string }) {
  const { t } = useTranslation();
  const { data: summary } = useQuery<Record<GameSlug, { total: number; mine: number; partnerDone: number }>>({
    queryKey: ["/api/games/summary", userId],
  });

  return (
    <div className="flex flex-col gap-2">
      <p className="px-1 text-sm font-extrabold">{t("games.title")}</p>
      <div className="-mx-4 flex gap-3 overflow-x-auto px-4 pb-1">
        {GAME_SLUGS.map((slug) => {
          const game = GAMES[slug];
          const progress = summary?.[slug];
          return (
            <Link key={slug} href={`/games/${slug}`} className="shrink-0">
              <div
                className={cn(
                  "flex h-32 w-36 flex-col justify-between rounded-3xl bg-gradient-to-br p-3 text-white shadow-md",
                  game.gradient
                )}
              >
                <div className="flex items-start justify-between">
                  <span className="text-2xl">{game.emoji}</span>
                  {game.adult && (
                    <span className="rounded-full bg-black/30 px-1.5 py-0.5 text-[10px] font-extrabold">18+</span>
                  )}
                </div>
                <div>
                  <p className="text-sm font-extrabold leading-tight">{game.name}</p>
                  <p className="text-xs font-semibold text-white/80">
                    {progress && progress.total > 0 ? `${progress.mine}/${progress.total}` : t("games.play")}
                  </p>
                </div>
              </div>
            </Link>
          );
        })}
      </div>
    </div>
  );
}

function UpcomingDatesCard({ dates }: { dates: any[] }) {
  const { t, lang } = useTranslation();
  return (
    <Card>
      <CardHeader className="flex-row items-center gap-2 space-y-0">
        <CalendarHeart className="h-5 w-5 text-primary" />
        <CardTitle>{t("home.upcomingDates")}</CardTitle>
      </CardHeader>
      <CardContent>
        {dates.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("home.noUpcomingDates")}</p>
        ) : (
          <div className="flex flex-col gap-3">
            {dates.map((d) => (
              <div key={d.id} className="flex items-center justify-between rounded-2xl bg-muted p-3">
                <div>
                  <p className="text-sm font-bold">{d.idea?.title}</p>
                  <p className="text-xs text-muted-foreground">
                    {new Date(d.scheduledAt).toLocaleDateString(bcp47(lang), { day: "numeric", month: "long" })}
                  </p>
                </div>
                <Badge>{d.idea?.category ? categoryLabel(t, d.idea.category) : ""}</Badge>
              </div>
            ))}
          </div>
        )}
        <Link href="/dates" className="mt-3 inline-block text-sm font-bold text-primary">
          {t("dates.title")} →
        </Link>
      </CardContent>
    </Card>
  );
}
