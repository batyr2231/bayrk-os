/**
 * Рендер фирменных визуалов BAYRK & CO без внешних генераторов изображений:
 * спецификация (JSON от Design Agent) → Satori (SVG) → Resvg (PNG) → Sharp (JPEG для Instagram).
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { Resvg } from "@resvg/resvg-js";
import satori from "satori";
import sharp from "sharp";

const require = createRequire(import.meta.url);
const fontDir = path.join(path.dirname(require.resolve("@fontsource/inter/package.json")), "files");
const font = (subset: string, weight: 400 | 600 | 700) =>
  readFileSync(path.join(fontDir, `inter-${subset}-${weight}-normal.woff`));

// Наборы шрифта Inter. latin-ext нужен для ₸ (U+20B8), cyrillic-ext — для казахских букв (ә ғ қ ң ө ү һ).
const SUBSETS = [
  ["Inter", "latin"],
  ["InterCyrillic", "cyrillic"],
  ["InterLatinExt", "latin-ext"],
  ["InterCyrillicExt", "cyrillic-ext"],
] as const;
const FONT_FAMILY = SUBSETS.map(([name]) => name).join(", ");

const FONTS = ([400, 600, 700] as const).flatMap((weight) =>
  SUBSETS.map(([name, subset]) => ({ name, data: font(subset, weight), weight, style: "normal" as const })),
);

/** Кодовые точки из таблицы cmap файла WOFF 1.0 (форматы 4 и 12). Только встроенные модули Node. */
export function woffCodepoints(buf: Buffer): Set<number> {
  const out = new Set<number>();
  if (buf.toString("ascii", 0, 4) !== "wOFF") return out;
  const numTables = buf.readUInt16BE(12);
  let cmap: Buffer | null = null;
  for (let i = 0; i < numTables; i++) {
    const e = 44 + i * 20;
    if (buf.toString("ascii", e, e + 4) !== "cmap") continue;
    const off = buf.readUInt32BE(e + 4);
    const comp = buf.readUInt32BE(e + 8);
    const orig = buf.readUInt32BE(e + 12);
    const raw = buf.subarray(off, off + comp);
    cmap = comp < orig ? inflateSync(raw) : Buffer.from(raw);
  }
  if (!cmap) return out;
  const n = cmap.readUInt16BE(2);
  for (let i = 0; i < n; i++) {
    const sub = cmap.readUInt32BE(4 + i * 8 + 4);
    const fmt = cmap.readUInt16BE(sub);
    if (fmt === 4) {
      const segX2 = cmap.readUInt16BE(sub + 6);
      const ends = sub + 14;
      const starts = ends + segX2 + 2;
      const deltas = starts + segX2;
      const ranges = deltas + segX2;
      for (let s = 0; s < segX2 / 2; s++) {
        const end = cmap.readUInt16BE(ends + s * 2);
        const start = cmap.readUInt16BE(starts + s * 2);
        const delta = cmap.readInt16BE(deltas + s * 2);
        const ro = cmap.readUInt16BE(ranges + s * 2);
        for (let c = start; c <= end && c !== 0xffff; c++) {
          let g: number;
          if (ro === 0) g = (c + delta) & 0xffff;
          else {
            const p = ranges + s * 2 + ro + (c - start) * 2;
            g = cmap.readUInt16BE(p);
            if (g !== 0) g = (g + delta) & 0xffff;
          }
          if (g !== 0) out.add(c);
        }
      }
    } else if (fmt === 12) {
      const groups = cmap.readUInt32BE(sub + 12);
      for (let gI = 0; gI < groups; gI++) {
        const p = sub + 16 + gI * 12;
        const start = cmap.readUInt32BE(p);
        const end = cmap.readUInt32BE(p + 4);
        if (cmap.readUInt32BE(p + 8) === 0 && start === end) continue;
        for (let c = start; c <= end; c++) out.add(c);
      }
    }
  }
  return out;
}

let coverage: Set<number> | null = null;
function glyphCoverage() {
  if (!coverage) {
    coverage = new Set<number>();
    for (const [, subset] of SUBSETS) for (const c of woffCodepoints(font(subset, 700))) coverage.add(c);
  }
  return coverage;
}

// Замены для частых символов, которых нет в Inter: стрелки, галочки, маркеры, знаки сравнения.
const REPLACE: Record<string, string> = {
  "✓": "", "✔": "", "✅": "", "☑": "", "✗": "", "✘": "", "❌": "", "✖": "",
  "●": "•", "○": "•", "▪": "•", "■": "•", "□": "•", "◆": "•", "◇": "•", "★": "•", "☆": "•",
  "≈": "~", "≤": "<=", "≥": ">=", "≠": "!=",
};

/**
 * Готовит текст к рендеру: заменяет частые символы, которых нет в шрифте, а остальные
 * (эмодзи, пиктограммы, редкие знаки) удаляет — вместо них Satori нарисовал бы пустой квадрат.
 */
export function sanitizeForFont(text: string): string {
  const cov = glyphCoverage();
  // Стрелка в конце строки («Листайте →») становится «»», внутри фразы («Откуда → куда») — тире.
  const arrows = text
    .normalize("NFC")
    .replace(/[→⇒➜➡⟶⮕▶►]\uFE0F?(?=[ \t]*$)/gm, "»")
    .replace(/[→⇒➜➡⟶⮕▶►←⇐⬅⟵◀◄]\uFE0F?/g, "—");
  let out = "";
  for (const ch of arrows) {
    const rep = REPLACE[ch];
    if (rep !== undefined) {
      out += rep;
      continue;
    }
    const cp = ch.codePointAt(0)!;
    if (ch === "\n" || ch === "\t" || cov.has(cp)) out += ch;
  }
  return out
    .replace(/[ \u00a0]{2,}/g, " ")
    .replace(/ +([.,!?:;)])/g, "$1")
    .split("\n")
    .map((l) => l.trim())
    .join("\n")
    .trim();
}

function sanitizeSpec(s: SlideSpec): SlideSpec {
  const t = (v?: string) => (v === undefined ? v : sanitizeForFont(v));
  return {
    ...s,
    kicker: t(s.kicker),
    headline: sanitizeForFont(s.headline),
    body: t(s.body),
    points: s.points?.map((p) => sanitizeForFont(p)).filter(Boolean),
    stat: s.stat ? { value: sanitizeForFont(s.stat.value), label: sanitizeForFont(s.stat.label) } : undefined,
  };
}

export type SlideTemplate = "cover" | "statement" | "list" | "stat" | "cta";

export interface SlideSpec {
  template: SlideTemplate;
  kicker?: string; // маленькая надпись сверху (рубрика)
  headline: string;
  body?: string;
  points?: string[];
  stat?: { value: string; label: string };
}

export interface RenderOptions {
  size: "post" | "story";
  theme: "dark" | "light";
  colors: { bg: string; fg: string; accent: string };
  brandName: string;
  handle: string;
  index?: number;
  total?: number;
}

type El = { type: string; props: { style?: Record<string, unknown>; children?: unknown } };
const h = (style: Record<string, unknown>, children?: unknown): El => ({
  type: "div",
  props: { style: { display: "flex", ...style }, children },
});

function headlineSize(text: string, base: number) {
  const n = text.length;
  if (n <= 28) return base;
  if (n <= 60) return Math.round(base * 0.78);
  if (n <= 100) return Math.round(base * 0.62);
  return Math.round(base * 0.5);
}

function slideElement(s: SlideSpec, o: RenderOptions, W: number, H: number): El {
  const dark = o.theme === "dark";
  const bg = dark ? o.colors.bg : o.colors.fg;
  const fg = dark ? o.colors.fg : o.colors.bg;
  const muted = o.colors.accent;
  const line = dark ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.12)";
  const pad = 88;
  const base = o.size === "story" ? 112 : 104;
  const CW = W - pad * 2; // ширина контента

  const header = h({ justifyContent: "space-between", alignItems: "center", width: CW }, [
    h({ fontSize: 26, fontWeight: 700, letterSpacing: 6, color: fg }, o.brandName.toUpperCase()),
    h(
      { fontSize: 24, color: muted, letterSpacing: 2 },
      o.total && o.total > 1 ? `${String(o.index ?? 1).padStart(2, "0")} / ${String(o.total).padStart(2, "0")}` : "",
    ),
  ]);

  const kicker = s.kicker
    ? h({ fontSize: 26, fontWeight: 600, color: muted, letterSpacing: 4, marginBottom: 36 }, s.kicker.toUpperCase())
    : null;

  let main: El;
  switch (s.template) {
    case "stat":
      main = h({ flexDirection: "column", width: CW }, [
        kicker,
        h({ fontSize: 260, fontWeight: 700, color: fg, lineHeight: 1, letterSpacing: -10 }, s.stat?.value ?? ""),
        h({ fontSize: 40, color: fg, marginTop: 28, lineHeight: 1.25, width: CW }, s.stat?.label ?? s.headline),
        s.body ? h({ fontSize: 30, color: muted, marginTop: 36, lineHeight: 1.45 }, s.body) : null,
      ]);
      break;
    case "list":
      main = h({ flexDirection: "column", width: CW }, [
        kicker,
        h({ fontSize: headlineSize(s.headline, base * 0.72), fontWeight: 700, color: fg, lineHeight: 1.08, letterSpacing: -2, marginBottom: 48 }, s.headline),
        ...(s.points ?? []).slice(0, 5).map((p, i) =>
          h({ borderTop: `1px solid ${line}`, paddingTop: 26, paddingBottom: 26, alignItems: "flex-start", width: CW }, [
            h({ fontSize: 28, color: muted, width: 72, fontWeight: 600 }, String(i + 1).padStart(2, "0")),
            h({ fontSize: 34, color: fg, lineHeight: 1.35, width: CW - 72 }, p),
          ]),
        ),
      ]);
      break;
    case "cta":
      main = h({ flexDirection: "column", width: CW }, [
        kicker,
        h({ fontSize: headlineSize(s.headline, base * 0.85), fontWeight: 700, color: fg, lineHeight: 1.05, letterSpacing: -3 }, s.headline),
        s.body ? h({ fontSize: 34, color: muted, marginTop: 40, lineHeight: 1.45 }, s.body) : null,
        h(
          {
            marginTop: 64,
            alignSelf: "flex-start",
            backgroundColor: fg,
            color: bg,
            fontSize: 30,
            fontWeight: 600,
            padding: "26px 44px",
            borderRadius: 999,
          },
          `Написать ${o.handle}`,
        ),
      ]);
      break;
    default: // cover | statement
      main = h({ flexDirection: "column", width: CW }, [
        kicker,
        h(
          {
            fontSize: headlineSize(s.headline, s.template === "cover" ? base * 1.1 : base),
            fontWeight: 700,
            color: fg,
            lineHeight: 1.02,
            letterSpacing: -4,
          },
          s.headline,
        ),
        s.body ? h({ fontSize: 36, color: muted, marginTop: 44, lineHeight: 1.45, width: CW }, s.body) : null,
      ]);
  }

  const footer = h({ justifyContent: "space-between", alignItems: "center", width: CW, borderTop: `1px solid ${line}`, paddingTop: 30 }, [
    h({ fontSize: 24, color: muted }, o.handle),
    h(
      { fontSize: 24, color: muted },
      s.template === "cover" && (o.total ?? 1) > 1 ? "Листайте »" : "bayrk.kz",
    ),
  ]);

  const inner = h(
    { width: CW, height: H - pad * 2, flexDirection: "column", justifyContent: "space-between" },
    [header, h({ flexDirection: "column", flexGrow: 1, justifyContent: "center", width: CW }, [main]), footer],
  );
  return h(
    { width: W, height: H, backgroundColor: bg, alignItems: "center", justifyContent: "center", fontFamily: FONT_FAMILY },
    [inner],
  );
}

export async function renderSlide(spec: SlideSpec, opts: RenderOptions): Promise<Buffer> {
  const W = 1080;
  const H = opts.size === "story" ? 1920 : 1350;
  const o = { ...opts, brandName: sanitizeForFont(opts.brandName), handle: sanitizeForFont(opts.handle) };
  const svg = await satori(slideElement(sanitizeSpec(spec), o, W, H) as any, { width: W, height: H, fonts: FONTS });
  const png = new Resvg(svg, { fitTo: { mode: "width", value: W } }).render().asPng();
  return sharp(png).jpeg({ quality: 92, mozjpeg: true }).toBuffer();
}
