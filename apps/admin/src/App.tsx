import type { AdminUser } from "@flowgate/protocol";
import { Toast } from "@heroui/react";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { I18nProvider } from "react-aria-components";
import { type AdminClient, createClient, getToken, setToken } from "./client/index.ts";
import { AdminContext, makeCan } from "./hooks/admin.tsx";
import { matchRoute, usePath } from "./lib/router.ts";
import { Audit } from "./screens/Audit.tsx";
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
    case "audit":
      return <Audit />;
    case "not-found":
      return <p className="text-muted">Page not found.</p>;
  }
}

function Authenticated({ c }: { c: AdminClient }) {
  const [user, setUser] = useState<AdminUser | null>(null);
  const [needLogin, setNeedLogin] = useState(!mock && !getToken());
  const [dark, setDark] = useDark();

  useEffect(() => {
    if (needLogin) return;
    c.me()
      .then(setUser)
      .catch(() => {
        setToken(null);
        setNeedLogin(true);
      });
  }, [c, needLogin]);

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
              setUser(null);
              setNeedLogin(!mock);
            },
          }
        : null,
    [c, user, dark, setDark],
  );

  if (needLogin) {
    return (
      <Login
        onToken={(tok) => {
          setToken(tok);
          setNeedLogin(false);
        }}
      />
    );
  }
  if (!ctx) return <LoadingBlock />;
  return (
    <AdminContext.Provider value={ctx}>
      <Shell>
        <Routes />
      </Shell>
    </AdminContext.Provider>
  );
}

export function App() {
  return (
    <I18nProvider locale="en-GB">
      <Toast.Provider placement="bottom end" />
      <Authenticated c={client} />
    </I18nProvider>
  );
}
