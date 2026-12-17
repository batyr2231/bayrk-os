"""
Проверка панели в браузере (Playwright): защита входа от перебора и показ ошибок записи.
Запускается из run.mjs. Печатает JSON со списком проверок.
"""
import json
import sys

from playwright.sync_api import sync_playwright

BASE = sys.argv[1]
PASSWORD = sys.argv[2]
SHOTS = sys.argv[3]
chrome = sys.argv[4] if len(sys.argv) > 4 else None
checks = []


def check(name, ok, detail=""):
    checks.append({"name": name, "ok": bool(ok), "detail": detail})


def attempt(page, pw):
    page.goto(f"{BASE}/login")
    page.fill("input[name=password]", pw)
    page.click("button")
    page.wait_for_timeout(1200)
    return page


with sync_playwright() as p:
    b = p.chromium.launch(executable_path=chrome) if chrome else p.chromium.launch()

    # IP A: перебор
    ctx_a = b.new_context(extra_http_headers={"x-forwarded-for": "203.0.113.10"}, viewport={"width": 1440, "height": 1000})
    pa = ctx_a.new_page()
    msgs = []
    for i in range(5):
        attempt(pa, f"wrong-password-{i}")
        msgs.append(pa.inner_text("form"))
    check("5 неверных паролей → «Неверный пароль»", all("Неверный пароль" in m for m in msgs))
    attempt(pa, "wrong-password-6")
    check("6-я попытка → блокировка", "Слишком много попыток" in pa.inner_text("form"), pa.inner_text("form")[-80:])
    attempt(pa, PASSWORD)
    check("верный пароль с заблокированного IP не пускает", "Слишком много попыток" in pa.inner_text("form") and "/login" in pa.url)

    # IP B: другой адрес не заблокирован
    ctx_b = b.new_context(extra_http_headers={"x-forwarded-for": "198.51.100.7"}, viewport={"width": 1440, "height": 1000})
    pb = ctx_b.new_page()
    attempt(pb, PASSWORD)
    pb.wait_for_timeout(1500)
    check("другой IP входит с верным паролем", pb.url.rstrip("/") == BASE, pb.url)

    # Ошибка записи: внедрённый сбой settings PATCH → сообщение в интерфейсе
    pb.goto(f"{BASE}/")
    pb.wait_for_timeout(1000)
    pb.locator("button.switch").first.click()
    pb.wait_for_timeout(4000)
    body = pb.inner_text("body")
    check("ошибка записи в базу показана пользователю", "Не удалось сохранить" in body)

    for name, url in [("plan", "/plan"), ("overview", "/"), ("costs", "/costs"), ("knowledge", "/knowledge")]:
        pb.goto(f"{BASE}{url}")
        pb.wait_for_timeout(1500)
        pb.screenshot(path=f"{SHOTS}/{name}.png", full_page=True)
    check("страница «План» открывается", "Контент-план на 30 дней" in (pb.goto(f"{BASE}/plan") and pb.inner_text("body")))
    b.close()

print(json.dumps(checks, ensure_ascii=False))
