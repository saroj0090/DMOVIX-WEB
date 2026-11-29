"use client";

import { Server } from "lucide-react";
import { PlayerProvider } from "@/types/player";

interface ServerSelectorProps {
  providers: PlayerProvider[];
  activeProviderId: string;
  onSelectServer: (providerId: string) => void;
}

export function ServerSelector({
  providers,
  activeProviderId,
  onSelectServer
}: ServerSelectorProps) {

  const serverLabels: Record<string, string> = {
    "server-1(multi-audio)": "Server 1 (Multi-Audio)",
    "server-2": "Server 2 (Download)",
    "server-3": "Server 3 (HD)",
    "server-4": "Server 4 (Fast HD)"
  };

  // Keep the existing provider IDs and URLs; only expose the four requested choices.
  const requestedOrder = ["server-1(multi-audio)", "server-2", "server-3", "server-4"];
  const servers = requestedOrder
    .map((id) => providers.find((provider) => provider.id === id))
    .filter((provider): provider is PlayerProvider => Boolean(provider && provider.enabled && provider.type === "iframe"));

  if (servers.length === 0) {
    return null;
  }

  return (
    <div className="rounded-2xl border border-white/10 bg-[#0e0e13] p-3.5 shadow-xl sm:p-4">
      <div className="mb-3 flex items-center gap-2">
        <div className="flex h-8 w-8 items-center justify-center rounded-xl border border-white/10 bg-white/5 text-red-500">
          <Server size={16} />
        </div>
        <div>
          <h3 className="text-sm font-bold text-white">
            Streaming Servers
          </h3>
          <p className="text-[11px] text-white/40">
            Switch provider if current stream is buffering
          </p>
        </div>
      </div>

      <div className="flex flex-wrap gap-2">
        {servers.map((provider) => {
          const isActive = provider.id === activeProviderId;

          return (
            <button
              key={provider.id}
              type="button"
              onClick={() => onSelectServer(provider.id)}
              aria-pressed={isActive}
              title={serverLabels[provider.id] || provider.name}
              className={`rounded-xl px-3.5 py-2.5 text-xs font-bold transition active:scale-95 ${isActive
                ? "bg-red-600 text-white font-black shadow-lg shadow-red-600/30"
                : "border border-white/10 bg-white/5 text-white/70 hover:bg-white/10 hover:text-white"
                }`}
            >
              {serverLabels[provider.id] || provider.name}
            </button>
          );
        })}
      </div>
    </div>
  );
}