import { Avatar, Button, Chip } from "@heroui/react";
import type { ReactNode } from "react";
import { useAdmin } from "../hooks/admin.tsx";
import { getLang, setLang, t } from "../i18n/index.ts";
import { matchRoute, usePath } from "../lib/router.ts";
import {
  FlowGateMark,
  IconAudit,
  IconIntegrations,
  IconLayouts,
  IconMoon,
  IconRooms,
  IconShield,
  IconSun,
} from "./icons.tsx";
import { RepublishBanner } from "./RepublishBanner.tsx";

/** Nav entries; labels are resolved at render time (the language can change). */
const NAV = [
  { href: "#/rooms", key: "rooms", icon: <IconRooms />, match: ["rooms", "room", "room-new"] },
  { href: "#/layouts", key: "layouts", icon: <IconLayouts />, match: ["layouts", "layout"] },
  {
    href: "#/integrations",
    key: "integrations",
    icon: <IconIntegrations />,
    match: ["integrations", "integration"],
    needs: "integrations.read",
  },
  {
    href: "#/access-rules",
    key: "accessRules",
    icon: <IconShield />,
    match: ["access-rules"],
    needs: "rules.read",
  },
  { href: "#/audit", key: "audit", icon: <IconAudit />, match: ["audit"], needs: "audit.read" },
] as const;

const initials = (name: string) =>
  name
    .split(/\s+/)
    .map((p) => p[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

export function Shell({ children }: { children: ReactNode }) {
  const { user, mock, dark, setDark, signOut, can } = useAdmin();
  const route = matchRoute(usePath());
  const nav = NAV.filter((n) => !("needs" in n) || can(n.needs)).map((n) => ({
    ...n,
    label: t.nav[n.key],
  }));
  return (
    <div className="flex min-h-screen">
      <aside className="sticky top-0 hidden h-screen w-64 shrink-0 flex-col border-e border-border bg-surface px-3 py-5 md:flex">
        <a href="#/rooms" className="mb-6 flex items-center gap-3 px-3">
          <FlowGateMark size={34} />
          <span className="leading-tight">
            <span className="block text-lg font-semibold">{t.brand}</span>
            <span className="block text-xs text-muted">{t.console}</span>
          </span>
        </a>
        <nav aria-label={t.nav.main} className="flex flex-col gap-1">
          {nav.map((n) => {
            const active = (n.match as readonly string[]).includes(route.name);
            return (
              <a
                key={n.href}
                href={n.href}
                aria-current={active ? "page" : undefined}
                className={`flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors ${
                  active
                    ? "bg-accent/10 text-accent"
                    : "text-muted hover:bg-default hover:text-foreground"
                }`}
              >
                {n.icon}
                {n.label}
              </a>
            );
          })}
        </nav>
        <div className="mt-auto flex items-center gap-3 px-2 pt-4">
          <Avatar size="sm">
            <Avatar.Fallback>{initials(user.name)}</Avatar.Fallback>
          </Avatar>
          <div className="min-w-0 flex-1 text-sm leading-tight">
            <div className="truncate font-medium">{user.name}</div>
            <div className="truncate text-xs text-muted">{user.roles.join(", ")}</div>
          </div>
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center justify-between gap-3 border-b border-border bg-surface/70 px-6 py-3 backdrop-blur">
          <div className="flex items-center gap-2 md:hidden">
            <FlowGateMark size={26} />
            <span className="font-semibold">{t.brand}</span>
          </div>
          <nav aria-label={t.nav.mobile} className="flex gap-1 md:hidden">
            {nav.map((n) => (
              <a
                key={n.href}
                href={n.href}
                className="rounded-lg px-2 py-1 text-sm text-muted hover:bg-default"
              >
                {n.label}
              </a>
            ))}
          </nav>
          <div className="ms-auto flex items-center gap-2">
            {mock ? (
              <Chip size="sm" color="warning" variant="soft">
                {t.common.mock}
              </Chip>
            ) : null}
            <Button
              size="sm"
              variant="ghost"
              aria-label={t.common.language}
              onPress={() => setLang(getLang() === "ar" ? "en" : "ar")}
            >
              <span lang={getLang() === "ar" ? "en" : "ar"}>{t.common.switchTo}</span>
            </Button>
            <Button
              isIconOnly
              size="sm"
              variant="ghost"
              aria-label={dark ? t.common.lightMode : t.common.darkMode}
              onPress={() => setDark(!dark)}
            >
              {dark ? <IconSun /> : <IconMoon />}
            </Button>
            <Button size="sm" variant="ghost" onPress={signOut}>
              {t.nav.signOut}
            </Button>
          </div>
        </div>
        <main className="mx-auto w-full max-w-[1400px] flex-1 px-6 py-8">
          <RepublishBanner />
          {children}
        </main>
      </div>
    </div>
  );
}
