import { BlockList } from "./BlockRenderer.tsx";
import { useUi } from "./context.tsx";
import { Shell, ThemePage } from "./Pages.tsx";
import { LangSwitch } from "./Small.tsx";

export default function BlocksPage() {
  const { layout, ctrl } = useUi();
  const page = layout.page;
  if (!page) return <ThemePage />;
  const state = ctrl.vm.kind;
  const two = page.arrangement === "main-aside";
  return (
    <Shell>
      <header className="mx-auto flex max-w-5xl items-center justify-between gap-4 px-5 py-4">
        <div className="flex min-w-0 flex-1 items-center gap-4">
          <BlockList blocks={page.header} state={state} />
        </div>
        <LangSwitch />
      </header>
      <main
        className={`mx-auto grid gap-5 px-5 pb-8 pt-2 ${two ? "max-w-5xl lg:grid-cols-[minmax(0,1fr)_20rem]" : "max-w-2xl"}`}
      >
        <div className="min-w-0 space-y-4">
          <BlockList blocks={page.main} state={state} />
        </div>
        {page.aside.length > 0 ? (
          <aside className={`min-w-0 space-y-4 ${two ? "" : ""}`}>
            <BlockList blocks={page.aside} state={state} />
          </aside>
        ) : null}
      </main>
      {page.footer.length > 0 ? (
        <div
          className={`mx-auto space-y-3 px-5 pb-6 text-muted ${two ? "max-w-5xl" : "max-w-2xl"}`}
        >
          <BlockList blocks={page.footer} state={state} />
        </div>
      ) : null}
    </Shell>
  );
}
