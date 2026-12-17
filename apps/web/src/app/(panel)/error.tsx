"use client";

export default function PanelError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="card" style={{ maxWidth: 560 }}>
      <h2>Не удалось загрузить данные</h2>
      <p className="muted">
        Скорее всего, нет связи с базой данных Supabase или схема не применена. Данные не потеряны — попробуйте ещё раз.
        {error.digest ? ` Код: ${error.digest}` : ""}
      </p>
      <div className="mt">
        <button className="btn" onClick={() => reset()}>Повторить</button>
      </div>
    </div>
  );
}
