/**
 * Рендер фирменных визуалов BAYRK & CO без внешних генераторов изображений:
 * спецификация (JSON от Design Agent) → Satori (SVG) → Resvg (PNG) → Sharp (JPEG для Instagram).
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Resvg } from "@resvg/resvg-js";
import satori from "satori";
import sharp from "sharp";

const require = createRequire(import.meta.url);
const fontDir = path.join(path.dirname(require.resolve("@fontsource/inter/package.json")), "files");
const font = (subset: string, weight: 400 | 600 | 700) =>
  readFileSync(path.join(fontDir, `inter-${subset}-${weight}-normal.woff`));

const FONTS = ([400, 600, 700] as const).flatMap((weight) => [
  { name: "Inter", data: font("latin", weight), weight, style: "normal" as const },
  { name: "InterCyrillic", data: font("cyrillic", weight), weight, style: "normal" as const },
]);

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
    { width: W, height: H, backgroundColor: bg, alignItems: "center", justifyContent: "center", fontFamily: "Inter, InterCyrillic" },
    [inner],
  );
}

export async function renderSlide(spec: SlideSpec, opts: RenderOptions): Promise<Buffer> {
  const W = 1080;
  const H = opts.size === "story" ? 1920 : 1350;
  const svg = await satori(slideElement(spec, opts, W, H) as any, { width: W, height: H, fonts: FONTS });
  const png = new Resvg(svg, { fitTo: { mode: "width", value: W } }).render().asPng();
  return sharp(png).jpeg({ quality: 92, mozjpeg: true }).toBuffer();
}
