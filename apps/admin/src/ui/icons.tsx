import type { ReactNode } from "react";

const base = {
  width: 18,
  height: 18,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};
const I = ({ children, size = 18 }: { children: ReactNode; size?: number }) => (
  // biome-ignore lint/a11y/noSvgWithoutTitle: decorative icon, hidden from assistive tech
  <svg {...base} width={size} height={size}>
    {children}
  </svg>
);

export const IconRooms = () => (
  <I>
    <rect x="4" y="3" width="16" height="18" rx="2" />
    <path d="M12 3v18M9 12h.01M15 12h.01" />
  </I>
);
export const IconLayouts = () => (
  <I>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <path d="M3 10h18M10 10v10" />
  </I>
);
export const IconAudit = () => (
  <I>
    <path d="M9 4h6a2 2 0 0 1 2 2v14H7V6a2 2 0 0 1 2-2Z" />
    <path d="M10 9h4M10 13h4M10 17h2" />
  </I>
);
export const IconSun = () => (
  <I>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
  </I>
);
export const IconMoon = () => (
  <I>
    <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5Z" />
  </I>
);
export const IconPlus = () => (
  <I>
    <path d="M12 5v14M5 12h14" />
  </I>
);
export const IconPhone = () => (
  <I>
    <rect x="7" y="2" width="10" height="20" rx="2" />
    <path d="M11 18h2" />
  </I>
);
export const IconDesktop = () => (
  <I>
    <rect x="3" y="4" width="18" height="12" rx="2" />
    <path d="M8 20h8M12 16v4" />
  </I>
);
export const IconGrip = () => (
  <I size={16}>
    <path d="M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01" strokeWidth={3} />
  </I>
);
export const IconLock = () => (
  <I size={14}>
    <rect x="5" y="11" width="14" height="9" rx="2" />
    <path d="M8 11V8a4 4 0 0 1 8 0v3" />
  </I>
);
export const IconUpload = () => (
  <I>
    <path d="M12 16V4M7 9l5-5 5 5M4 20h16" />
  </I>
);
export const IconCheck = () => (
  <I size={16}>
    <path d="m5 12 5 5 9-10" />
  </I>
);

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
