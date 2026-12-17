"use client";

import { useActionState } from "react";
import { login } from "../actions";

export default function LoginPage() {
  const [state, action, pending] = useActionState(login, null as { error?: string } | null);
  return (
    <main className="login">
      <form action={action}>
        <h1>BAYRK OS</h1>
        <p>AI Social Media Manager</p>
        <input className="input" type="password" name="password" placeholder="Пароль администратора" autoFocus required />
        <button className="btn white lg" disabled={pending}>
          {pending ? "Вход…" : "Войти"}
        </button>
        {state?.error && <span style={{ color: "#ff453a", fontSize: 13 }}>{state.error}</span>}
      </form>
    </main>
  );
}
