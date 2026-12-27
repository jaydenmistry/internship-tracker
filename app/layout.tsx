import type { Metadata } from "next";
import { Geist_Mono, Inter } from "next/font/google";
import { cookies, headers } from "next/headers";
import { identityFromHeaders } from "@/lib/auth";
import { loadWeekProgress, type WeekProgress } from "@/lib/applications/progress";
import { loadTrack } from "@/lib/track-setting";
import { DEFAULT_TRACK, type Track } from "@/lib/tracks";
import { CompactNav, Sidebar } from "@/components/NavLinks";
import { SIDEBAR_COOKIE, THEME_COOKIE, type Theme } from "@/components/preferences";
import "./globals.css";

const inter = Inter({
  variable: "--font-inter",
  subsets: ["latin"],
  axes: ["opsz"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

export const metadata: Metadata = {
  title: "Internship Tracker",
  description: "Ranked internship and new-grad listings, and application tracking.",
};

export default async function RootLayout({ children }: LayoutProps<"/">) {
  // Display only. proxy.ts and each action's own guard do the actual gating;
  // by the time this renders, the request has already been through both.
  const identity = identityFromHeaders(await headers());
  // Display preferences live in cookies, not localStorage, so the server
  // renders the chosen theme and sidebar on the first byte — no flash.
  const jar = await cookies();
  const theme: Theme = jar.get(THEME_COOKIE)?.value === "light" ? "light" : "dark";
  const sidebarCollapsed = jar.get(SIDEBAR_COOKIE)?.value === "collapsed";
  // A database hiccup hides the weekly goal ring, never the app, and one of
  // these failing is no reason for the other to.
  const week: WeekProgress | null = await loadWeekProgress().catch(() => null);
  const track: Track = await loadTrack().catch(() => DEFAULT_TRACK);

  return (
    <html
      lang="en"
      data-theme={theme}
      className={`${inter.variable} ${geistMono.variable} h-full antialiased`}
    >
      {/* h-full + min-h-0 on main: the listings table owns its own scroll
          container, so the page itself must not grow past the viewport. */}
      <body className="flex h-full overflow-hidden bg-canvas text-ink">
        <Sidebar
          identity={identity}
          logoutUrl={process.env.AUTH_LOGOUT_URL || null}
          initialCollapsed={sidebarCollapsed}
          initialTheme={theme}
          week={week}
          track={track}
        />
        <div className="flex min-w-0 flex-1 flex-col">
          <CompactNav initialTheme={theme} week={week} track={track} />
          <main className="flex min-h-0 flex-1 flex-col overflow-y-auto">{children}</main>
        </div>
      </body>
    </html>
  );
}
