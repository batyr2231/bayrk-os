"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useActionState, useEffect, useState, useTransition } from "react";

type Result = { ok: true; message?: string } | { ok: false; error: string };
type ActionResult = Result | void;

/** Обновление серверных данных без перезагрузки — панель «живая». */
export function AutoRefresh({ seconds = 8 }: { seconds?: number }) {
  const router = useRouter();
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === "visible" && !document.querySelector("form[data-dirty='1']")) router.refresh();
    }, seconds * 1000);
    return () => clearInterval(t);
  }, [router, seconds]);
  return null;
}

export function NavLink({ href, children, count }: { href: string; children: React.ReactNode; count?: number }) {
  const path = usePathname();
  const active = href === "/" ? path === "/" : path.startsWith(href);
  return (
    <Link href={href} className={active ? "active" : ""}>
      <span>{children}</span>
      {count ? <span className="count">{count}</span> : null}
    </Link>
  );
}

function Feedback({ result }: { result: Result | null }) {
  if (!result) return null;
  if (!result.ok) return <span className="feedback error" role="alert">{result.error}</span>;
  return result.message ? <span className="feedback ok">{result.message}</span> : null;
}

/** Кнопка серверного действия: подтверждение, индикатор, показ ошибки. */
export function ActionButton({
  action,
  children,
  confirm,
  className = "btn",
}: {
  action: () => Promise<ActionResult>;
  children: React.ReactNode;
  confirm?: string;
  className?: string;
}) {
  const [pending, start] = useTransition();
  const [result, setResult] = useState<Result | null>(null);
  return (
    <span className="action">
      <button
        type="button"
        className={className}
        disabled={pending}
        onClick={() => {
          if (confirm && !window.confirm(confirm)) return;
          setResult(null);
          start(async () => {
            try {
              setResult(((await action()) as Result | undefined) ?? null);
            } catch {
              setResult({ ok: false, error: "Нет связи с сервером панели" });
            }
          });
        }}
      >
        {pending ? "…" : children}
      </button>
      <Feedback result={result} />
    </span>
  );
}

export function Switch({ on, action, label }: { on: boolean; action: () => Promise<ActionResult>; label: string }) {
  const [pending, start] = useTransition();
  const [result, setResult] = useState<Result | null>(null);
  return (
    <span className="action">
      <button
        type="button"
        aria-label={label}
        aria-pressed={on}
        className={`switch${on ? " on" : ""}`}
        disabled={pending}
        style={pending ? { opacity: 0.5 } : undefined}
        onClick={() =>
          start(async () => {
            try {
              setResult(((await action()) as Result | undefined) ?? null);
            } catch {
              setResult({ ok: false, error: "Нет связи с сервером панели" });
            }
          })
        }
      />
      {result && !result.ok && <Feedback result={result} />}
    </span>
  );
}

/** Форма серверного действия с показом результата и ошибок записи. */
export function ActionForm({
  action,
  children,
  className,
  style,
}: {
  action: (form: FormData) => Promise<ActionResult>;
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
}) {
  const [result, formAction, pending] = useActionState(async (_: Result | null, fd: FormData): Promise<Result | null> => {
    try {
      return ((await action(fd)) as Result | undefined) ?? null;
    } catch {
      return { ok: false as const, error: "Нет связи с сервером панели" };
    }
  }, null);
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    if (result?.ok) setDirty(false);
  }, [result]);
  return (
    <form action={formAction} className={className} style={style} data-dirty={dirty ? "1" : "0"} onChange={() => setDirty(true)} aria-busy={pending}>
      <fieldset disabled={pending} style={{ border: 0, display: "contents" }}>
        {children}
      </fieldset>
      <Feedback result={result} />
    </form>
  );
}
