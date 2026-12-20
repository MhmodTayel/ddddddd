import type { AdminUser } from "@flowgate/protocol";
import { Toast } from "@heroui/react";
import { lazy, Suspense, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { I18nProvider } from "react-aria-components";
import { type AuthPhase, interactiveLogin, onSessionLost, startAuth } from "./auth/flow.ts";
import { allowDevToken, oidcConfig, sso } from "./auth/index.ts";
import { type AdminClient, authHooks, createClient, getToken, setToken } from "./client/index.ts";
import { AdminContext, makeCan, useAdmin } from "./hooks/admin.tsx";
import { getLang, intlLocale, subscribeLang, t } from "./i18n/index.ts";
import { matchRoute, usePath } from "./lib/router.ts";
import { AccessRules } from "./screens/AccessRules.tsx";
import { Audit } from "./screens/Audit.tsx";
import { IntegrationEditor } from "./screens/IntegrationEditor.tsx";
import { Integrations } from "./screens/Integrations.tsx";
import { LayoutsList } from "./screens/LayoutsList.tsx";
import { LiveRoom } from "./screens/LiveRoom.tsx";
import { Login } from "./screens/Login.tsx";
import { RoomEditor } from "./screens/RoomEditor.tsx";
import { RoomsList } from "./screens/RoomsList.tsx";
import { LoadingBlock } from "./ui/common.tsx";
import { Shell } from "./ui/Shell.tsx";

// The layout editor (theme/blocks/html + preview) is the heaviest screen: load it on demand.
const LayoutEditor = lazy(() => import("./screens/LayoutEditor.tsx"));

const params = new URLSearchParams(location.search);
const { client, mock } = createClient(params);

function useDark(): [boolean, (d: boolean) => void] {
  const [dark, setDark] = useState(() => {
    const q = params.get("theme");
    if (q === "dark") return true;
    if (q === "light") return false;
    try {
      const s = localStorage.getItem("flowgate:admin:dark");
      if (s !== null) return s === "1";
    } catch {
      // ignore
    }
    return matchMedia("(prefers-color-scheme: dark)").matches;
  });
  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
    document.documentElement.dataset.theme = dark ? "dark" : "light";
  }, [dark]);
  return [
    dark,
    (d) => {
      setDark(d);
      try {
        localStorage.setItem("flowgate:admin:dark", d ? "1" : "0");
      } catch {
        // ignore
      }
    },
  ];
}

function Routes() {
  const route = matchRoute(usePath());
  const { can } = useAdmin();
  switch (route.name) {
    case "rooms":
      return <RoomsList />;
    case "room-new":
      return <RoomEditor key="new" id={null} />;
    case "room":
      return route.view === "live" ? (
        <LiveRoom key={route.id} id={route.id} />
      ) : (
        <RoomEditor key={route.id} id={route.id} />
      );
    case "layouts":
      return <LayoutsList />;
    case "layout":
      return (
        <Suspense fallback={<LoadingBlock />}>
          <LayoutEditor key={route.id} id={route.id} />
        </Suspense>
      );
    case "integrations":
      return can("integrations.read") ? <Integrations /> : <Forbidden />;
    case "integration":
      return can("integrations.read") ? (
        <IntegrationEditor key={route.id} id={route.id} />
      ) : (
        <Forbidden />
      );
    case "access-rules":
      return can("rules.read") ? <AccessRules /> : <Forbidden />;
    case "audit":
      return can("audit.read") ? <Audit /> : <Forbidden />;
    case "not-found":
      return <p className="text-muted">{t.common.notFound}</p>;
  }
}

function Forbidden() {
  return <p className="text-muted">{t.common.noPermission}</p>;
}

/** Start-up auth: mock = ready; SSO = callback / silent re-login / login page; else dev token. */
function useAuthPhase(): [AuthPhase, (p: AuthPhase) => void] {
  const [phase, setPhase] = useState<AuthPhase>(
    mock || (!oidcConfig && getToken()) ? { kind: "ready" } : { kind: "working" },
  );
  useEffect(() => {
    if (mock || (!oidcConfig && getToken())) return;
    let live = true;
    void startAuth(!!getToken()).then((p) => live && setPhase(p));
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    authHooks.onUnauthenticated = () => {
      if (mock) return;
      setToken(null);
      void onSessionLost().then(setPhase);
    };
  }, []);
  return [phase, setPhase];
}

function Authenticated({ c }: { c: AdminClient }) {
  const [user, setUser] = useState<AdminUser | null>(null);
  const [phase, setPhase] = useAuthPhase();
  const [ssoError, setSsoError] = useState<string | null>(null);
  const [dark, setDark] = useDark();
  const ready = phase.kind === "ready";

  useEffect(() => {
    if (!ready) return;
    // A 401 here already reached `authHooks.onUnauthenticated` (login redirect / page).
    c.me().then(setUser, () => undefined);
  }, [c, ready]);

  const ctx = useMemo(
    () =>
      user
        ? {
            client: c,
            user,
            mock,
            can: makeCan(user),
            dark,
            setDark,
            signOut: () => {
              setToken(null);
              sso?.clear();
              setUser(null);
              setPhase({ kind: "login", message: null, ended: false });
            },
          }
        : null,
    [c, user, dark, setDark, setPhase],
  );

  if (phase.kind === "login") {
    return (
      <Login
        showDevToken={allowDevToken}
        message={ssoError ?? phase.message}
        ended={phase.ended}
        {...(oidcConfig
          ? {
              onSso: () => {
                setSsoError(null);
                void interactiveLogin().then((e) => e && setSsoError(e));
              },
            }
          : {})}
        onToken={(tok) => {
          setToken(tok);
          setPhase({ kind: "ready" });
        }}
      />
    );
  }
  if (!ctx)
    return <LoadingBlock label={phase.kind === "working" ? t.login.ssoWorking : undefined} />;
  return (
    <AdminContext.Provider value={ctx}>
      <Shell>
        <Routes />
      </Shell>
    </AdminContext.Provider>
  );
}

export function App() {
  // Remount the whole tree on a language change: `t` is a live view, nothing may keep stale text.
  const lang = useSyncExternalStore(subscribeLang, getLang);
  return (
    <I18nProvider key={lang} locale={intlLocale()}>
      <Toast.Provider placement="bottom end" />
      <Authenticated c={client} />
    </I18nProvider>
  );
}
