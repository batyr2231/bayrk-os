import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "BAYRK OS — AI Social Media Manager",
  description: "Панель управления AI-агентами BAYRK & CO",
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ru">
      <body>{children}</body>
    </html>
  );
}
