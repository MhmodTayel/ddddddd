import type { AssetRef } from "@flowgate/protocol";
import { pickLocalized } from "../layout/copy.ts";
import { isSafeHttpsUrl } from "../layout/theme.ts";
import { useUi } from "./context.tsx";

export function FlowGateMark({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <rect x="3" y="6" width="5" height="22" rx="2" fill="var(--accent)" />
      <rect x="24" y="6" width="5" height="22" rx="2" fill="var(--accent)" />
      <rect x="3" y="3" width="26" height="5" rx="2.5" fill="var(--accent)" />
      <circle cx="11.5" cy="20" r="2" fill="var(--success)" opacity=".45" />
      <circle cx="16" cy="20" r="2" fill="var(--success)" opacity=".75" />
      <circle cx="20.5" cy="20" r="2" fill="var(--success)" />
    </svg>
  );
}

const HEIGHT = { sm: "h-7", md: "h-9", lg: "h-14" } as const;

export function AssetImage({ asset, className }: { asset: AssetRef; className?: string }) {
  const { lang, layout } = useUi();
  if (!isSafeHttpsUrl(asset.url)) return null;
  return (
    <img
      src={asset.url}
      width={asset.width}
      height={asset.height}
      alt={pickLocalized(asset.alt, lang, layout.defaultLocale) ?? ""}
      loading="lazy"
      decoding="async"
      className={className}
    />
  );
}

/** Customer logo (light/dark variants) or the built-in FlowGate wordmark for Tazkarti. */
export function Brand({ size = "md" }: { size?: keyof typeof HEIGHT }) {
  const { t, layout } = useUi();
  const { logo, logoDark } = layout.branding;
  if (logo && isSafeHttpsUrl(logo.url)) {
    const cls = `${HEIGHT[size]} w-auto max-w-[14rem] object-contain`;
    return (
      <div className="flex items-center" role="img" aria-label={t.brandAria}>
        <AssetImage asset={logo} className={`${cls} ${logoDark ? "fg-logo-light" : ""}`} />
        {logoDark ? <AssetImage asset={logoDark} className={`${cls} fg-logo-dark`} /> : null}
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2" role="img" aria-label={t.brandAria}>
      <FlowGateMark size={size === "lg" ? 40 : 28} />
      <div className="leading-tight">
        <div className="text-lg font-bold tracking-tight">FlowGate</div>
        <div className="text-xs text-muted">{t.forTazkarti}</div>
      </div>
    </div>
  );
}
