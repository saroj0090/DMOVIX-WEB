
"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState, useRef } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, ChevronLeft, ChevronRight, Loader2, AlertCircle, RotateCcw } from "lucide-react";

import { Media, Episode } from "@/types/media";
import { AdPlayer } from "./AdPlayer";
import { MediaCard } from "./MediaCard";
import { SeasonSelector } from "./SeasonSelector";
import { EpisodeSelector } from "./EpisodeSelector";
import { ServerSelector } from "./ServerSelector";

import { adConfig } from "@/lib/ads";
import { getEligibleProviders, getProviderEmbedUrl } from "@/lib/player";
import { PlayerProvider } from "@/types/player";
import { TELEGRAM_GROUP_URL } from "./telegramgroup";

interface WatchClientProps {
  item: Media;
  initialEpisode: number;
  initialSeason: number;
  episodes: Episode[];
  seasonNumbers?: number[];
  relatedMedia?: Media[];
}

export function WatchClient({
  item,
  initialEpisode,
  initialSeason,
  episodes: initialEpisodes,
  seasonNumbers = [1],
  relatedMedia = []
}: WatchClientProps) {
  const router = useRouter();

  const [season, setSeason] = useState(initialSeason);
  const [currentEpisodeNum, setCurrentEpisodeNum] = useState(initialEpisode);
  const [episodes, setEpisodes] = useState<Episode[]>(initialEpisodes);
  const [loadingEpisodes, setLoadingEpisodes] = useState(false);

  // Filter iframe providers
  const providers = useMemo(() => {
    return getEligibleProviders(item.type, true).filter(
      (provider) => provider.enabled && provider.type === "iframe"
    );
  }, [item.type]);

  // Set default active provider ID dynamically on initial render
  const [activeProviderId, setActiveProviderId] = useState<string>(
    () => providers[0]?.id || ""
  );

  const activeProvider: PlayerProvider | null = useMemo(() => {
    return (
      providers.find((provider) => provider.id === activeProviderId) ||
      providers[0] ||
      null
    );
  }, [providers, activeProviderId]);

  const providerUrl = useMemo(() => {
    if (!activeProvider) return null;

    return getProviderEmbedUrl(activeProvider, {
      id: item.id,
      type: item.type,
      season,
      episode: currentEpisodeNum
    });
  }, [activeProvider, item.id, item.type, season, currentEpisodeNum]);

  // Server 3: Disable iframe sandbox completely.
  // Server 1 and the remaining servers retain their original behavior.
  const sandboxAttribute = useMemo(() => {
    const serverIndex = providers.findIndex(
      (p) => p.id === activeProvider?.id
    );

    // Server 3: No sandbox attribute.
    if (serverIndex === 2) {
      return undefined;
    }

    // Server 1: Strict sandbox.
    if (serverIndex === 0) {
      return "allow-scripts allow-same-origin allow-forms allow-presentation";
    }

    // Server 2: Original behavior (no sandbox).
    if (serverIndex === 1) {
      return undefined;
    }

    // Server 4 and above: Original relaxed sandbox.
    return "allow-scripts allow-same-origin allow-forms allow-presentation allow-popups allow-popups-to-escape-sandbox";
  }, [activeProvider, providers]);

  // Player lifecycle states
  const [playerStatus, setPlayerStatus] = useState<"loading" | "ready" | "error">("loading");
  const [retryCount, setRetryCount] = useState<number>(0);
  const [initKey, setInitKey] = useState<number>(1);
  const [isIframeDestroyed, setIsIframeDestroyed] = useState<boolean>(false);

  // Refs for tracking async tokens, timeouts, and unmount cleanup
  const timeoutTimerRef = useRef<NodeJS.Timeout | null>(null);
  const transitionTimerRef = useRef<NodeJS.Timeout | null>(null);
  const initTokenRef = useRef<number>(1);

  // Pre-roll ad state management
  const [isAdPlaying, setIsAdPlaying] = useState<boolean>(
    Boolean(adConfig.enabled && adConfig.showPreRoll && adConfig.adVideoUrl)
  );

  useEffect(() => {
    setIsAdPlaying(
      Boolean(adConfig.enabled && adConfig.showPreRoll && adConfig.adVideoUrl)
    );
  }, [item.id, item.type, season, currentEpisodeNum]);

  // Helper to trigger automatic retry (up to 2 retries) or transition to error state
  const triggerAutoRetry = useCallback(
    (currentAttempt: number, token: number) => {
      if (initTokenRef.current !== token) return;

      if (timeoutTimerRef.current) {
        clearTimeout(timeoutTimerRef.current);
        timeoutTimerRef.current = null;
      }

      if (currentAttempt < 2) {
        const nextAttempt = currentAttempt + 1;
        setRetryCount(nextAttempt);
        setPlayerStatus("loading");
        setIsIframeDestroyed(true);

        transitionTimerRef.current = setTimeout(() => {
          if (initTokenRef.current !== token) return;
          setIsIframeDestroyed(false);
          setInitKey((k) => k + 1);
        }, 120);
      } else {
        setPlayerStatus("error");
      }
    },
    []
  );

  // Reset and initialize player when media, episode, season or providers change
  useEffect(() => {
    if (providers.length > 0) {
      setActiveProviderId(providers[0].id);
    } else {
      setActiveProviderId("");
    }
    setRetryCount(0);
    setPlayerStatus("loading");
    setIsIframeDestroyed(false);
    setInitKey((k) => k + 1);
    initTokenRef.current = Date.now() + Math.random();
  }, [item.id, item.type, season, currentEpisodeNum, providers]);

  // Manage iframe load timeout lifecycle
  useEffect(() => {
    if (isAdPlaying || isIframeDestroyed || !providerUrl) {
      return;
    }

    const token = initTokenRef.current;

    // Clear any previous timeout
    if (timeoutTimerRef.current) {
      clearTimeout(timeoutTimerRef.current);
      timeoutTimerRef.current = null;
    }

    // Safety timeout: if iframe does not fire onLoad within 8500ms, retry or fail
    timeoutTimerRef.current = setTimeout(() => {
      if (initTokenRef.current === token) {
        triggerAutoRetry(retryCount, token);
      }
    }, 8500);

    return () => {
      if (timeoutTimerRef.current) {
        clearTimeout(timeoutTimerRef.current);
        timeoutTimerRef.current = null;
      }
    };
  }, [providerUrl, isIframeDestroyed, initKey, isAdPlaying, retryCount, triggerAutoRetry]);

  // Clean up all timers on unmount
  useEffect(() => {
    return () => {
      if (timeoutTimerRef.current) {
        clearTimeout(timeoutTimerRef.current);
        timeoutTimerRef.current = null;
      }
      if (transitionTimerRef.current) {
        clearTimeout(transitionTimerRef.current);
        transitionTimerRef.current = null;
      }
    };
  }, []);

  // Iframe load handler
  const handleIframeLoad = useCallback(() => {
    if (timeoutTimerRef.current) {
      clearTimeout(timeoutTimerRef.current);
      timeoutTimerRef.current = null;
    }
    setPlayerStatus("ready");
  }, []);

  // Iframe error handler
  const handleIframeError = useCallback(() => {
    const token = initTokenRef.current;
    triggerAutoRetry(retryCount, token);
  }, [retryCount, triggerAutoRetry]);

  // Server selection with complete cleanup of previous iframe
  const handleServerSelect = useCallback((providerId: string) => {
    if (timeoutTimerRef.current) {
      clearTimeout(timeoutTimerRef.current);
      timeoutTimerRef.current = null;
    }
    if (transitionTimerRef.current) {
      clearTimeout(transitionTimerRef.current);
      transitionTimerRef.current = null;
    }

    const newToken = Date.now() + Math.random();
    initTokenRef.current = newToken;

    // Completely destroy previous player iframe
    setIsIframeDestroyed(true);
    setRetryCount(0);
    setPlayerStatus("loading");
    setActiveProviderId(providerId);

    transitionTimerRef.current = setTimeout(() => {
      setIsIframeDestroyed(false);
      setInitKey((k) => k + 1);
    }, 60);
  }, []);

  // Manual retry handler
  const handleManualRetry = useCallback(() => {
    if (timeoutTimerRef.current) {
      clearTimeout(timeoutTimerRef.current);
      timeoutTimerRef.current = null;
    }
    if (transitionTimerRef.current) {
      clearTimeout(transitionTimerRef.current);
      transitionTimerRef.current = null;
    }

    const newToken = Date.now() + Math.random();
    initTokenRef.current = newToken;

    setIsIframeDestroyed(true);
    setRetryCount(0);
    setPlayerStatus("loading");

    transitionTimerRef.current = setTimeout(() => {
      setIsIframeDestroyed(false);
      setInitKey((k) => k + 1);
    }, 60);
  }, []);

  // Try next server helper for error screen
  const handleTryNextServer = useCallback(() => {
    if (providers.length <= 1) return;
    const currentIndex = providers.findIndex((p) => p.id === activeProvider?.id);
    const nextIndex = (currentIndex + 1) % providers.length;
    const nextProvider = providers[nextIndex];
    if (nextProvider) {
      handleServerSelect(nextProvider.id);
    }
  }, [providers, activeProvider, handleServerSelect]);

  const currentEpisode = useMemo(() => {
    if (item.type !== "tv") return null;

    return (
      episodes.find((episode) => episode.episode === currentEpisodeNum) ||
      episodes[0] ||
      null
    );
  }, [item.type, episodes, currentEpisodeNum]);

  const handleSeasonChange = useCallback(
    async (newSeason: number) => {
      setSeason(newSeason);
      setCurrentEpisodeNum(1);

      if (providers.length > 0) {
        setActiveProviderId(providers[0].id);
      }

      router.replace(
        `/watch/${item.id}?type=tv&season=${newSeason}&episode=1`,
        { scroll: false }
      );

      if (item.type !== "tv") return;

      setLoadingEpisodes(true);

      try {
        const res = await fetch(
          `/api/episodes?tvId=${item.id}&season=${newSeason}`
        );

        if (res.ok) {
          setEpisodes(await res.json());
        }
      } catch {
        // Keep existing episodes if request fails
      } finally {
        setLoadingEpisodes(false);
      }
    },
    [item.id, item.type, router, providers]
  );

  const handlePrevEpisode = () => {
    if (currentEpisodeNum <= 1) return;
    const nextEpisode = currentEpisodeNum - 1;
    setCurrentEpisodeNum(nextEpisode);

    router.replace(
      `/watch/${item.id}?type=tv&season=${season}&episode=${nextEpisode}`,
      { scroll: false }
    );
  };

  const handleNextEpisode = () => {
    if (currentEpisodeNum >= episodes.length) return;
    const nextEpisode = currentEpisodeNum + 1;
    setCurrentEpisodeNum(nextEpisode);

    router.replace(
      `/watch/${item.id}?type=tv&season=${season}&episode=${nextEpisode}`,
      { scroll: false }
    );
  };

  const handleEpisodeSelect = (episode: Episode) => {
    setCurrentEpisodeNum(episode.episode);

    router.replace(
      `/watch/${item.id}?type=tv&season=${season}&episode=${episode.episode}`,
      { scroll: false }
    );

    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const returnHref =
    item.type === "tv" ? `/tv/${item.id}` : `/movie/${item.id}`;

  return (
    <div className="watch-page min-h-screen bg-[#060608] text-white">
      {/* Header */}
      <div className="watch-page-header border-b border-white/[0.08] bg-[#09090e]/95 backdrop-blur-xl px-4 py-3 sm:px-6 md:px-8">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-4">
          <Link
            href={returnHref}
            className="flex flex-none items-center gap-2 rounded-full border border-white/15 bg-white/5 px-3.5 py-1.5 text-xs font-bold text-white transition hover:bg-white/10 active:scale-95 sm:text-sm"
          >
            <ArrowLeft size={16} />
            <span>Back to Details</span>
          </Link>

          <div className="truncate text-center">
            <h2 className="truncate text-sm font-bold text-white sm:text-base">
              {item.title}
            </h2>

            {item.type === "tv" && currentEpisode && (
              <p className="text-[11px] text-white/50">
                Season {season}, Ep {currentEpisode.episode}: {currentEpisode.title}
              </p>
            )}
          </div>

          <span className="flex-none rounded-md bg-red-600 px-2.5 py-0.5 text-[10px] font-black uppercase tracking-wider text-white shadow-sm">
            {item.quality || "4K UHD"}
          </span>
        </div>
      </div>

      <div className="watch-content mx-auto space-y-5">
        <div className="flex h-[68px] items-center sm:h-[80px]">
          <a
            href={TELEGRAM_GROUP_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="group mx-auto flex w-fit max-w-[calc(100%-2rem)] items-center gap-2 rounded-xl border border-sky-400/20 bg-[#0b1420] px-3 py-1.5 text-white shadow-md shadow-black/20 transition duration-200 hover:-translate-y-0.5 hover:border-sky-400/40"
          >
            <span className="flex h-7 w-7 flex-none items-center justify-center rounded-full bg-[#229ED9] transition-transform duration-200 group-hover:scale-105">
              <svg aria-hidden="true" viewBox="0 0 24 24" className="h-5 w-5 fill-white">
                <path d="M21.7 3.4a1.7 1.7 0 0 0-1.8-.3L2.8 9.7c-1.2.5-1.2 1.2-.2 1.5l4.4 1.4 1.7 5.3c.2.7.1 1 .8 1 .5 0 .8-.2 1.1-.5l2.1-2 4.4 3.3c.8.4 1.4.2 1.6-.8l2.9-13.7c.3-1.2-.2-1.7-.9-1.8ZM8 12.3l9.5-6c.5-.3.9-.1.5.2l-7.8 7-.3 3.2L8 12.3Z" />
              </svg>
            </span>
            <span className="min-w-0 flex-1">
              <span className="block whitespace-nowrap text-xs font-bold tracking-wide text-white sm:text-[13px]">JOIN OUR TELEGRAM GROUP</span>
            </span>
          </a>
        </div>

        {/* Provider Player Frame */}
        <div className="watch-player-frame" style={{ marginTop: 0 }}>
          {isAdPlaying && adConfig.adVideoUrl ? (
            <AdPlayer
              adVideoUrl={adConfig.adVideoUrl}
              duration={adConfig.adDuration}
              skipEnabled={adConfig.skipEnabled}
              skipAfterSeconds={adConfig.skipAfterSeconds}
              onComplete={() => setIsAdPlaying(false)}
              title={item.title}
            />
          ) : providerUrl ? (
            <>
              {/* Proper Player Loading Overlay */}
              {playerStatus === "loading" && (
                <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-black/90 backdrop-blur-md transition-opacity">
                  <div className="relative flex items-center justify-center">
                    <div className="absolute h-16 w-16 rounded-full border-2 border-red-500/20 animate-ping" />
                    <Loader2 size={38} className="animate-spin text-red-500" />
                  </div>
                  <div className="mt-4 text-center px-4">
                    <p className="text-sm font-bold text-white tracking-wide">
                      {retryCount > 0
                        ? `Retrying playback (${retryCount}/2)...`
                        : `Connecting to ${activeProvider?.name || "Server"}...`}
                    </p>
                    <p className="mt-1 text-xs text-white/50">
                      {retryCount > 0
                        ? "Re-initializing secure streaming gateway"
                        : "Establishing authorized streaming connection"}
                    </p>
                  </div>
                </div>
              )}

              {/* Playback Failed UI */}
              {playerStatus === "error" && (
                <div className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-[#09090e]/98 backdrop-blur-md p-6 text-center shadow-2xl">
                  <div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-red-500/20 bg-red-500/10 text-red-400 mb-3.5 shadow-inner">
                    <AlertCircle size={28} />
                  </div>

                  <h3 className="text-lg sm:text-xl font-bold text-white">
                    Playback failed — Tap to retry
                  </h3>

                  <p className="mt-2 max-w-md text-xs sm:text-sm text-white/50 leading-relaxed">
                    Could not connect to {activeProvider?.name || "the server"}. The stream may be temporarily slow, unreachable, or blocked on your network.
                  </p>

                  <div className="mt-5 flex flex-wrap items-center justify-center gap-3">
                    <button
                      onClick={handleManualRetry}
                      className="flex items-center gap-2 rounded-full bg-white px-6 py-2.5 text-xs font-black text-black shadow-lg hover:bg-zinc-200 transition active:scale-95"
                    >
                      <RotateCcw size={14} />
                      <span>Tap to retry</span>
                    </button>

                    {providers.length > 1 && (
                      <button
                        onClick={handleTryNextServer}
                        className="flex items-center gap-2 rounded-xl border border-white/15 bg-white/5 px-4 py-2.5 text-xs font-bold text-white hover:bg-white/10 transition active:scale-95"
                      >
                        <span>Try Next Server</span>
                        <ChevronRight size={14} />
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* Active Iframe Player */}
              {!isIframeDestroyed && (
                <iframe
                  key={`${providerUrl}-${initKey}`}
                  src={providerUrl}
                  title={item.title}
                  allow="autoplay; fullscreen; picture-in-picture; encrypted-media; accelerometer; gyroscope; clipboard-write; web-share"
                  allowFullScreen
                  referrerPolicy="origin"
                  loading="eager"
                  sandbox={sandboxAttribute}
                  onLoad={handleIframeLoad}
                  onError={handleIframeError}
                  className="h-full w-full border-0 bg-black"
                />
              )}
            </>
          ) : (
            <div className="flex h-full items-center justify-center text-sm text-white/50">
              No iframe provider is configured for this content.
            </div>
          )}
        </div>

        {/* Mobile-only details: shown below the 16:9 player */}
        <div className="watch-mobile-details">
          <h1 className="text-base font-bold text-white">{item.title}</h1>
          <p className="mt-1 text-xs text-amber-300">
            {item.type === "tv" ? "TV Show" : "Movie"}
          </p>
        </div>

        {/* Server Selector */}
        <div className="space-y-1.5">
          <ServerSelector
            providers={providers}
            activeProviderId={activeProvider?.id || ""}
            onSelectServer={handleServerSelect}
          />
          <p className="text-center text-[11px] text-white/40">
            Switch servers if playback fails or buffers.
          </p>
        </div>

        {/* TV Episodes */}
        {item.type === "tv" && (
          <>
            <div className="flex items-center justify-between rounded-2xl border border-white/10 bg-white/[0.03] p-3">
              <button
                onClick={handlePrevEpisode}
                disabled={currentEpisodeNum <= 1}
                className="flex items-center gap-2 rounded-xl bg-white/10 px-4 py-2 text-xs font-bold text-white transition hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-30"
              >
                <ChevronLeft size={16} />
                <span>Previous Episode</span>
              </button>

              <span className="text-xs font-bold text-white/70">
                S{season} · E{currentEpisodeNum}
              </span>

              <button
                onClick={handleNextEpisode}
                disabled={currentEpisodeNum >= episodes.length}
                className="flex items-center gap-2 rounded-xl bg-white/10 px-4 py-2 text-xs font-bold text-white transition hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-30"
              >
                <span>Next Episode</span>
                <ChevronRight size={16} />
              </button>
            </div>

            <div className="space-y-4">
              <SeasonSelector
                seasons={seasonNumbers.length > 0 ? seasonNumbers : [1]}
                activeSeason={season}
                onSeasonChange={handleSeasonChange}
                totalEpisodes={episodes.length}
              />

              <div className="relative">
                {loadingEpisodes && (
                  <div className="absolute inset-0 z-10 flex items-center justify-center rounded-2xl bg-black/60 backdrop-blur-sm">
                    <Loader2 size={28} className="animate-spin text-cinema" />
                  </div>
                )}

                {episodes.length > 0 ? (
                  <EpisodeSelector
                    episodes={episodes}
                    currentEpisodeNum={currentEpisodeNum}
                    showId={item.id}
                    backdrop={item.backdrop}
                    onSelectEpisode={handleEpisodeSelect}
                  />
                ) : !loadingEpisodes ? (
                  <div className="rounded-2xl border border-white/10 bg-white/[0.02] p-8 text-center text-sm text-white/40">
                    No episodes available for this season.
                  </div>
                ) : null}
              </div>
            </div>
          </>
        )}

        {/* Related Content */}
        {relatedMedia.length > 0 && (
          <div className="space-y-4 pt-6">
            <h3 className="text-base font-bold tracking-wide text-white sm:text-lg">
              You May Also Like
            </h3>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-6">
              {relatedMedia.map((rel) => (
                <MediaCard key={rel.id} item={rel} />
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
