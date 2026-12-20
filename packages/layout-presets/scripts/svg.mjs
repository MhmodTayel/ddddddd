// Original SVG compositions for the preset assets (no third-party artwork, no real brands).
// Deterministic: a seeded PRNG makes every run produce the same pictures.

export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const f = (n) => Math.round(n * 10) / 10;

/** Night stadium: sky, floodlight beams, crowd bokeh, perspective pitch with line markings. */
export function stadiumNight(w = 1600, h = 900) {
  const r = rng(11);
  const horizon = h * 0.5;
  const lights = [0.12, 0.34, 0.66, 0.88].map((x) => [x * w, h * 0.12]);
  const beams = lights
    .map(([lx, ly], i) => {
      const tx = w * (0.22 + i * 0.185);
      return `<polygon points="${f(lx - 10)},${f(ly)} ${f(lx + 10)},${f(ly)} ${f(tx + 330)},${f(h * 0.93)} ${f(tx - 330)},${f(h * 0.93)}" fill="url(#beam)"/>`;
    })
    .join("");
  const glows = lights
    .map(
      ([lx, ly]) =>
        `<circle cx="${f(lx)}" cy="${f(ly)}" r="150" fill="url(#bloom)"/><circle cx="${f(lx)}" cy="${f(ly)}" r="11" fill="#ffffff"/>`,
    )
    .join("");
  let crowd = "";
  for (let row = 0; row < 7; row++) {
    const y = horizon - 70 + row * 15;
    for (let i = 0; i < 90; i++) {
      const x = r() * w;
      const hue = [38, 200, 330, 55][Math.floor(r() * 4)];
      crowd += `<circle cx="${f(x)}" cy="${f(y + r() * 6)}" r="${f(1.5 + r() * 2.5)}" fill="hsl(${hue} 90% ${Math.round(55 + r() * 30)}%)" opacity="${f(0.25 + r() * 0.5)}"/>`;
    }
  }
  const px = w / 2;
  const top = horizon + 40;
  const lineY = (t) => top + (h - top) * t;
  const half = (t) => 330 + (w * 0.95 - 330) * t;
  const quad = (t0, t1, k0 = 1, k1 = 1) =>
    `${f(px - half(t0) * k0)},${f(lineY(t0))} ${f(px + half(t0) * k0)},${f(lineY(t0))} ${f(px + half(t1) * k1)},${f(lineY(t1))} ${f(px - half(t1) * k1)},${f(lineY(t1))}`;
  const pitch = `
  <polygon points="${quad(0, 1)}" fill="url(#grass)"/>
  <g fill="none" stroke="#e7fff8" stroke-opacity="0.38" stroke-width="3">
    <polygon points="${quad(0, 1)}"/>
    <line x1="${f(px - half(0.5))}" y1="${f(lineY(0.5))}" x2="${f(px + half(0.5))}" y2="${f(lineY(0.5))}"/>
    <ellipse cx="${px}" cy="${f(lineY(0.5))}" rx="${f(half(0.5) * 0.34)}" ry="${f((h - top) * 0.13)}"/>
    <polygon points="${quad(0.1, 0.28, 0.46, 0.5)}"/>
    <polygon points="${quad(0.74, 1, 0.5, 0.46)}"/>
  </g>
  <g opacity="0.07">${[0, 2, 4].map((i) => `<polygon points="${quad(i / 5, (i + 1) / 5)}" fill="#fff"/>`).join("")}</g>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
<defs>
  <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#03061a"/><stop offset="0.55" stop-color="#0a1a4a"/><stop offset="1" stop-color="#14306e"/></linearGradient>
  <linearGradient id="beam" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#dff1ff" stop-opacity="0.55"/><stop offset="1" stop-color="#9ad0ff" stop-opacity="0"/></linearGradient>
  <radialGradient id="bloom"><stop offset="0" stop-color="#bfe3ff" stop-opacity="0.85"/><stop offset="1" stop-color="#bfe3ff" stop-opacity="0"/></radialGradient>
  <linearGradient id="grass" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0d4a47"/><stop offset="1" stop-color="#062f2c"/></linearGradient>
  <linearGradient id="stand" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#050a22"/><stop offset="1" stop-color="#0b1538"/></linearGradient>
  <filter id="soft"><feGaussianBlur stdDeviation="9"/></filter>
</defs>
<rect width="${w}" height="${h}" fill="url(#sky)"/>
<rect y="${f(horizon - 90)}" width="${w}" height="${f(h - horizon + 90)}" fill="url(#stand)"/>
<g filter="url(#soft)">${beams}</g>
${crowd}
${pitch}
${glows}
</svg>`;
}

/** Concert: vivid diagonal gradient, bokeh discs, upward spotlight fans, sparkle dust. */
export function concertGlow(w = 1600, h = 900) {
  const r = rng(29);
  const hues = ["#22d3ee", "#f472b6", "#fde047", "#a78bfa", "#fb7185"];
  let bokeh = "";
  for (let i = 0; i < 26; i++) {
    const rad = 40 + r() * 130;
    bokeh += `<circle cx="${f(r() * w)}" cy="${f(r() * h)}" r="${f(rad)}" fill="${hues[i % hues.length]}" opacity="${f(0.1 + r() * 0.2)}"/>`;
  }
  const fans = [0.2, 0.5, 0.8]
    .map((x, i) => {
      const bx = x * w;
      const spread = 190 + i * 15;
      return `<polygon points="${f(bx - 8)},${h + 10} ${f(bx + 8)},${h + 10} ${f(bx + spread)},${f(h * 0.05)} ${f(bx - spread)},${f(h * 0.05)}" fill="url(#spot)"/>`;
    })
    .join("");
  let dust = "";
  for (let i = 0; i < 160; i++) {
    dust += `<circle cx="${f(r() * w)}" cy="${f(r() * h)}" r="${f(0.8 + r() * 2.2)}" fill="#fff" opacity="${f(0.2 + r() * 0.6)}"/>`;
  }
  const waves = [0.78, 0.84, 0.9]
    .map(
      (y, i) =>
        `<path d="M0 ${f(h * y)} C ${w * 0.25} ${f(h * (y - 0.07))}, ${w * 0.5} ${f(h * (y + 0.07))}, ${w * 0.75} ${f(h * (y - 0.03))} S ${w * 0.95} ${f(h * y)}, ${w} ${f(h * (y - 0.02))}" fill="none" stroke="#fff" stroke-opacity="${f(0.22 - i * 0.05)}" stroke-width="3"/>`,
    )
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
<defs>
  <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#2a0a5e"/><stop offset="0.5" stop-color="#b0147a"/><stop offset="1" stop-color="#ff6a3d"/></linearGradient>
  <linearGradient id="spot" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#fff" stop-opacity="0.5"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>
  <filter id="b1"><feGaussianBlur stdDeviation="22"/></filter>
  <filter id="b2"><feGaussianBlur stdDeviation="7"/></filter>
</defs>
<rect width="${w}" height="${h}" fill="url(#bg)"/>
<g filter="url(#b1)">${bokeh}</g>
<g filter="url(#b2)">${fans}</g>
${waves}
${dust}
</svg>`;
}

/** Wide banner: sunrise palette, concentric arcs, triangles and a stripe field. */
export function heroBanner(w = 1600, h = 640) {
  const stripes = Array.from(
    { length: 14 },
    (_, i) =>
      `<rect x="${f(w * 0.62 + i * 34)}" y="0" width="14" height="${h}" fill="#fff" opacity="0.07" transform="skewX(-20)"/>`,
  ).join("");
  const rings = [330, 260, 190, 120]
    .map(
      (rad, i) =>
        `<circle cx="${w * 0.3}" cy="${h * 1.05}" r="${rad * 1.5}" fill="${["#f97316", "#fb923c", "#fdba74", "#fed7aa"][i]}" opacity="0.92"/>`,
    )
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0f766e"/><stop offset="0.6" stop-color="#0e7490"/><stop offset="1" stop-color="#1e3a8a"/></linearGradient></defs>
<rect width="${w}" height="${h}" fill="url(#g)"/>
${stripes}
${rings}
<polygon points="${w * 0.58},${h} ${w * 0.78},${h * 0.18} ${w * 0.98},${h}" fill="#134e4a" opacity="0.85"/>
<polygon points="${w * 0.7},${h} ${w * 0.86},${h * 0.4} ${w * 1.02},${h}" fill="#0f766e" opacity="0.9"/>
<circle cx="${w * 0.8}" cy="${h * 0.22}" r="38" fill="#fde68a"/>
<circle cx="${w * 0.1}" cy="${h * 0.2}" r="10" fill="#fff" opacity="0.7"/><circle cx="${w * 0.17}" cy="${h * 0.34}" r="6" fill="#fff" opacity="0.5"/><circle cx="${w * 0.46}" cy="${h * 0.15}" r="8" fill="#fff" opacity="0.6"/>
</svg>`;
}

const MARKS = {
  hex: (c, a) =>
    `<polygon points="52,10 90,31 90,75 52,96 14,75 14,31" fill="${c}"/><path d="M34 70 V42 L52 32 L70 42 V70" fill="none" stroke="${a}" stroke-width="7" stroke-linejoin="round"/>`,
  circle: (c, a) =>
    `<circle cx="52" cy="53" r="42" fill="${c}"/><path d="M26 62 A26 26 0 0 1 78 62" fill="none" stroke="${a}" stroke-width="8" stroke-linecap="round"/><circle cx="52" cy="40" r="7" fill="${a}"/>`,
  tri: (c, a) =>
    `<polygon points="52,8 96,92 8,92" fill="${c}" opacity="0.95"/><polygon points="52,38 74,82 30,82" fill="${a}"/>`,
  square: (c, a) =>
    `<rect x="10" y="10" width="86" height="86" rx="22" fill="${c}"/><path d="M30 68 L52 28 L74 68 Z" fill="none" stroke="${a}" stroke-width="8" stroke-linejoin="round"/>`,
};

/** Generic placeholder logo: a geometric mark plus a neutral wordmark (480×120, transparent). */
export function logo({ mark, word, color, accent, text }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="120" viewBox="0 0 480 120">
<g transform="translate(6 6)">${MARKS[mark](color, accent)}</g>
<text x="124" y="76" font-family="DejaVu Sans, Arial, sans-serif" font-weight="700" font-size="50" letter-spacing="3" fill="${text}">${word}</text>
</svg>`;
}

/** Placeholder sponsor: a generic shape with "Partner X" (280×80, transparent). */
export function partner({ letter, color }) {
  const marks = {
    a: `<circle cx="40" cy="40" r="26" fill="${color}"/>`,
    b: `<rect x="14" y="14" width="52" height="52" rx="10" fill="${color}" transform="rotate(12 40 40)"/>`,
    c: `<polygon points="40,10 70,64 10,64" fill="${color}"/>`,
  };
  return `<svg xmlns="http://www.w3.org/2000/svg" width="280" height="80" viewBox="0 0 280 80">
${marks[letter]}
<text x="86" y="50" font-family="DejaVu Sans, Arial, sans-serif" font-weight="700" font-size="28" fill="${color}">Partner ${letter.toUpperCase()}</text>
</svg>`;
}
