
"use client";

import Link from "next/link";
import {
  Menu,
  Search,
  X,
  Home,
  Film,
  Tv,
  Compass,
  Bookmark,
  ChevronRight,
  User,
  Sparkles,
  ShieldCheck,
  Radio,
  Bell,
  CheckCheck
} from "lucide-react";

import { useState, useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { useMyList } from "@/context/MyListContext";
import { Logo } from "./Logo";

export function Header() {
  const [open, setOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [hasScrolled, setHasScrolled] = useState(false);

  const pathname = usePathname();
  const { count } = useMyList();
  const notifRef = useRef<HTMLDivElement>(null);

  // Pages where logo and menu appear only after scrolling
  const compactPages = [
    "/movies",
    "/tv",
    "/my-list",
    "/movie-party"
  ];

  const isLiveTV = pathname.startsWith("/live-tv");
  const isSearchPage = pathname === "/search";

  const isCompactPage = compactPages.some(
    (page) =>
      pathname === page || pathname.startsWith(page + "/")
  );

  // Detect scrolling
  useEffect(() => {
    const handleScroll = () => {
      setHasScrolled(window.scrollY > 80);
    };

    handleScroll();

    window.addEventListener("scroll", handleScroll, {
      passive: true
    });

    return () => {
      window.removeEventListener("scroll", handleScroll);
    };
  }, []);

  // Close notifications on outside click
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (
        notifRef.current &&
        !notifRef.current.contains(e.target as Node)
      ) {
        setNotificationsOpen(false);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);

    return () => {
      document.removeEventListener(
        "mousedown",
        handleClickOutside
      );
    };
  }, []);

  // Lock body scroll when mobile menu is open
  useEffect(() => {
    if (!open) return;

    const originalOverflow = document.body.style.overflow;
    const originalTouchAction = document.body.style.touchAction;

    document.body.style.overflow = "hidden";
    document.body.style.touchAction = "none";

    return () => {
      document.body.style.overflow = originalOverflow || "";
      document.body.style.touchAction =
        originalTouchAction || "";
    };
  }, [open]);

  // Close menu and notifications on route change
  useEffect(() => {
    setOpen(false);
    setNotificationsOpen(false);
  }, [pathname]);

  // Visibility rules
  const showLeftControls =
    !isLiveTV && !isSearchPage && (!isCompactPage || hasScrolled);

  const showGlobalSearch = !isLiveTV;

  const links = [
    { href: "/", label: "Home", icon: Home },
    { href: "/movies", label: "Movies", icon: Film },
    { href: "/tv", label: "TV Shows", icon: Tv },
    { href: "/live-tv", label: "Live TV", icon: Radio },
    { href: "/new-popular", label: "New & Popular", icon: Compass },
    {
      href: "/my-list",
      label: "My List",
      icon: Bookmark,
      badge: count
    }
  ];

  const quickGenres = [
    "Action",
    "Sci-Fi",
    "Drama",
    "Thriller",
    "Comedy",
    "Crime",
    "Adventure"
  ];

  const sampleNotifications = [
    {
      id: "1",
      title: "New Episodes of Slow Horses",
      desc: "Season 4 episode 6 is now streaming in 4K UHD.",
      time: "Just now",
      unread: true
    },
    {
      id: "2",
      title: "Cyberpunk: Edgerunners",
      desc: "Trending #1 in Animation & Sci-Fi globally.",
      time: "2h ago",
      unread: true
    },
    {
      id: "3",
      title: "Live TV Sports Alert",
      desc: "Live stream coverage is now active.",
      time: "5h ago",
      unread: false
    }
  ];

  if (pathname.startsWith("/watch/")) return null;

  return (
    <>
      <header
        className="fixed top-0 inset-x-0 z-40 bg-transparent border-none shadow-none py-4 sm:py-5 px-4 sm:px-6 md:px-10 lg:px-12 xl:px-14 2xl:px-16 pointer-events-none"
      >
        <div className="w-full flex items-center justify-between pointer-events-auto">

          {/* LEFT: MENU + LOGO */}

          <div
            className={`flex items-center gap-3 transition-all duration-300 ${showLeftControls
              ? "opacity-100 visible"
              : "opacity-0 invisible pointer-events-none"
              }`}
          >
            <button
              aria-label="Open menu"
              onClick={() => setOpen(true)}
              className="md:hidden flex h-9 w-9 items-center justify-center rounded-full border border-white/10 bg-black/40 text-white/90 transition active:scale-95"
            >
              <Menu size={18} />
            </button>

            <Logo size="md" markOnly={true} />
          </div>

          {/* RIGHT: SEARCH + NOTIFICATIONS */}

          <div className="flex items-center gap-2.5 sm:gap-3.5">

            {showGlobalSearch && (
              <Link
                aria-label="Search"
                href="/search"
                className="flex h-9 w-9 sm:h-10 sm:w-10 items-center justify-center rounded-full border border-white/10 bg-black/40 text-white/80 transition-all duration-200 hover:border-white/25 hover:bg-black/70 hover:text-white hover:scale-105 active:scale-95 backdrop-blur-md"
              >
                <Search size={17} />
              </Link>
            )}

            {/* Notification Bell */}

            <div className="relative" ref={notifRef}>
              <button
                onClick={() =>
                  setNotificationsOpen(!notificationsOpen)
                }
                aria-label="Notifications"
                className="relative flex h-9 w-9 sm:h-10 sm:w-10 items-center justify-center rounded-full border border-white/10 bg-black/40 text-white/80 transition-all duration-200 hover:border-white/25 hover:bg-black/70 hover:text-white hover:scale-105 active:scale-95 backdrop-blur-md"
              >
                <Bell size={17} />

                <span className="absolute -top-1 -right-1 flex h-4 min-w-[18px] items-center justify-center rounded-full bg-red-600 px-1 text-[9px] font-black text-white shadow-[0_2px_8px_rgba(229,9,20,0.7)]">
                  9+
                </span>
              </button>

              {/* Notification Popover */}

              {notificationsOpen && (
                <div className="absolute right-0 mt-3 w-80 sm:w-96 rounded-2xl border border-white/10 bg-[#0e0e13]/95 p-4 shadow-[0_20px_50px_rgba(0,0,0,0.9)] backdrop-blur-2xl z-50 animate-fade-in">

                  <div className="flex items-center justify-between border-b border-white/10 pb-3">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-bold text-white">
                        Notifications
                      </span>

                      <span className="rounded-full bg-red-600/20 px-2 py-0.5 text-[10px] font-extrabold text-red-500">
                        3 New
                      </span>
                    </div>

                    <button
                      onClick={() =>
                        setNotificationsOpen(false)
                      }
                      className="text-white/40 hover:text-white text-xs flex items-center gap-1"
                    >
                      <CheckCheck size={14} />
                      Mark read
                    </button>
                  </div>

                  <div className="divide-y divide-white/5 max-h-72 overflow-y-auto no-scrollbar">
                    {sampleNotifications.map((notif) => (
                      <div
                        key={notif.id}
                        className={`py-3 transition hover:bg-white/[0.03] px-1 rounded-lg ${notif.unread
                          ? "bg-white/[0.02]"
                          : "opacity-75"
                          }`}
                      >
                        <div className="flex items-center justify-between">
                          <p className="text-xs font-bold text-white">
                            {notif.title}
                          </p>

                          <span className="text-[10px] text-white/40">
                            {notif.time}
                          </span>
                        </div>

                        <p className="mt-1 text-[11px] text-white/60 line-clamp-2">
                          {notif.desc}
                        </p>
                      </div>
                    ))}
                  </div>

                  <div className="border-t border-white/10 pt-2.5 text-center">
                    <Link
                      href="/new-popular"
                      onClick={() =>
                        setNotificationsOpen(false)
                      }
                      className="text-xs font-semibold text-red-500 hover:text-red-400"
                    >
                      Explore all trending releases →
                    </Link>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </header>

      {/* MOBILE DRAWER */}

      {open && (
        <div
          className="fixed inset-0 z-[120] bg-black/80 backdrop-blur-md transition-opacity duration-300 md:hidden"
          onClick={() => setOpen(false)}
        >
          <aside
            onClick={(e) => e.stopPropagation()}
            className="mr-auto flex h-full w-[85vw] max-w-[320px] flex-col bg-[#0b0b10] border-r border-white/10 p-5 shadow-2xl overflow-y-auto"
          >

            {/* Drawer Header */}

            <div className="flex items-center justify-between border-b border-white/10 pb-4">
              <div onClick={() => setOpen(false)}>
                <Logo size="sm" markOnly={false} />
              </div>

              <button
                aria-label="Close menu"
                onClick={() => setOpen(false)}
                className="rounded-full p-2 text-white/70 hover:bg-white/10 hover:text-white"
              >
                <X size={20} />
              </button>
            </div>

            {/* User Profile */}

            <div className="mt-5 flex items-center gap-3.5 rounded-2xl border border-white/10 bg-white/[0.04] p-3.5">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-tr from-red-600 to-rose-700 font-bold text-white shadow-md">
                <User size={18} />
              </div>

              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-1.5">
                  <p className="truncate text-sm font-bold text-white">
                    VIP Member
                  </p>

                  <ShieldCheck
                    size={14}
                    className="text-red-500 flex-none"
                  />
                </div>

                <p className="text-[11px] text-white/45">
                  Doomsplay Cinematic Streaming
                </p>
              </div>
            </div>

            {/* Navigation */}

            <div className="mt-6 flex-1 space-y-1.5">
              <p className="px-3 text-[11px] font-bold uppercase tracking-wider text-white/40">
                Navigation
              </p>

              {links.map(
                ({ href, label, icon: Icon, badge }) => {
                  const isActive =
                    pathname === href ||
                    (href === "/live-tv" &&
                      pathname.startsWith("/live-tv"));

                  return (
                    <Link
                      key={href}
                      href={href}
                      onClick={() => setOpen(false)}
                      className={`flex items-center justify-between rounded-xl px-3.5 py-3 text-sm font-semibold transition ${isActive
                        ? "bg-red-600 text-white font-bold shadow-lg shadow-red-600/30"
                        : "text-white/80 hover:bg-white/5 hover:text-white"
                        }`}
                    >
                      <div className="flex items-center gap-3">
                        <Icon
                          size={19}
                          className={
                            isActive
                              ? "text-white"
                              : "text-white/60"
                          }
                        />

                        <span>{label}</span>
                      </div>

                      {typeof badge === "number" &&
                        badge > 0 ? (
                        <span
                          className={`rounded-full px-2 py-0.5 text-xs font-bold ${isActive
                            ? "bg-black text-white"
                            : "bg-red-600 text-white"
                            }`}
                        >
                          {badge}
                        </span>
                      ) : (
                        <ChevronRight
                          size={16}
                          className={
                            isActive
                              ? "text-white/70"
                              : "text-white/30"
                          }
                        />
                      )}
                    </Link>
                  );
                }
              )}

              {/* Search in Drawer */}

              <Link
                href="/search"
                onClick={() => setOpen(false)}
                className={`flex items-center justify-between rounded-xl px-3.5 py-3 text-sm font-semibold transition ${pathname === "/search"
                  ? "bg-red-600 text-white font-bold shadow-lg shadow-red-600/30"
                  : "text-white/80 hover:bg-white/5 hover:text-white"
                  }`}
              >
                <div className="flex items-center gap-3">
                  <Search
                    size={19}
                    className={
                      pathname === "/search"
                        ? "text-white"
                        : "text-white/60"
                    }
                  />

                  <span>Search</span>
                </div>

                <ChevronRight
                  size={16}
                  className="text-white/30"
                />
              </Link>
            </div>

            {/* Genres */}

            <div className="mt-6 border-t border-white/10 pt-5">
              <div className="flex items-center gap-1.5 px-1 text-[11px] font-bold uppercase tracking-wider text-white/40">
                <Sparkles
                  size={12}
                  className="text-red-500"
                />

                <span>Explore Genres</span>
              </div>

              <div className="mt-3 flex flex-wrap gap-1.5">
                {quickGenres.map((genre) => (
                  <Link
                    key={genre}
                    href={`/search?genre=${encodeURIComponent(
                      genre
                    )}`}
                    onClick={() => setOpen(false)}
                    className="rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-xs text-white/70 hover:border-red-500 hover:bg-red-500/10 hover:text-red-400 transition"
                  >
                    {genre}
                  </Link>
                ))}
              </div>
            </div>

            {/* Footer */}

            <div className="mt-6 border-t border-white/10 pt-4 text-center">
              <p className="text-[11px] text-white/35">
                Doomsplay Cinematic Streaming
              </p>
            </div>
          </aside>
        </div>
      )}
    </>
  );
}
