// Проверка рендера без внешних сервисов: npm run smoke:design -w @bayrk/worker
import { mkdirSync, writeFileSync } from "node:fs";
import { renderSlide, type SlideSpec } from "../design/render.js";

const slides: SlideSpec[] = [
  { template: "cover", kicker: "AI-автоматизация", headline: "Что AI-агент может взять на себя в отделе продаж" },
  { template: "list", headline: "Что автоматизировать в первую очередь", points: ["Ответы на заявки из Instagram и WhatsApp", "Запись клиентов в CRM", "Напоминания и повторные продажи"] },
  { template: "stat", kicker: "Тестовый слайд", headline: "", stat: { value: "24/7", label: "AI-агент отвечает на заявки круглосуточно, без выходных" } },
  { template: "cta", headline: "Разберём ваш процесс бесплатно", body: "Покажем, что можно автоматизировать уже в этом месяце." },
];

mkdirSync("out", { recursive: true });
const colors = { bg: "#0A0A0A", fg: "#FFFFFF", accent: "#A1A1A6" };
for (const [i, s] of slides.entries()) {
  const jpg = await renderSlide(s, { size: "post", theme: i === 2 ? "light" : "dark", colors, brandName: "BAYRK & CO", handle: "@bayrk.co", index: i + 1, total: slides.length });
  writeFileSync(`out/slide-${i + 1}.jpg`, jpg);
  console.log(`out/slide-${i + 1}.jpg`, jpg.length, "bytes");
}
const story = await renderSlide({ template: "statement", kicker: "Stories", headline: "Сколько заявок вы теряете ночью?" }, { size: "story", theme: "dark", colors, brandName: "BAYRK & CO", handle: "@bayrk.co" });
writeFileSync("out/story.jpg", story);
console.log("out/story.jpg", story.length, "bytes");
