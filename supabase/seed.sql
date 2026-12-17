-- Начальные данные BAYRK OS. Безопасно запускать повторно.

insert into settings (id, brand, competitors) values (1, '{
  "name": "BAYRK & CO",
  "handle": "@bayrk.co",
  "tone": "Уверенно, по делу, без воды. Премиально и технологично, но понятно владельцу бизнеса. Русский язык, допускаются казахские вставки по уместности.",
  "audience": "Владельцы малого и среднего бизнеса в Алматы и Казахстане: сервисы, клиники, автобизнес, торговля. Хотят меньше рутины и больше заявок.",
  "offer": "AI-автоматизация (от 90 000 ₸), AI-агенты (от 100 000 ₸), интеграции бизнес-систем (от 80 000 ₸), сайты, CRM и Telegram-боты (от 50 000 ₸).",
  "colors": { "bg": "#0A0A0A", "fg": "#FFFFFF", "accent": "#A1A1A6" },
  "cta": "Напишите в Direct или Telegram — разберём ваш процесс бесплатно"
}'::jsonb, '{}')
on conflict (id) do nothing;

-- Проверенные кейсы (kind = 'case') вносит только администратор через панель → «База знаний».
-- Агентам запрещено упоминать клиентов и результаты, которых нет среди проверенных кейсов.

insert into agents (id, name, model) values
  ('manager',    'Manager Agent',    'claude-opus-5-5'),
  ('research',   'Research Agent',   'claude-sonnet-5-5'),
  ('strategy',   'Strategy Agent',   'claude-sonnet-5-5'),
  ('content',    'Content Agent',    'claude-sonnet-5-5'),
  ('design',     'Design Agent',     'claude-sonnet-5-5'),
  ('publishing', 'Publishing Agent', 'claude-haiku-5-5'),
  ('analytics',  'Analytics Agent',  'claude-sonnet-5-5'),
  ('sales',      'Sales Agent',      'claude-haiku-5-5')
on conflict (id) do nothing;

insert into knowledge (kind, title, content, source_agent, pinned)
select v.kind, v.title, v.content, 'admin', true
from (values
  ('brand', 'Позиционирование BAYRK & CO',
   'BAYRK & CO — IT-компания из Алматы. Главное направление — AI-автоматизация и AI-агенты для бизнеса; сайты, CRM и Telegram-боты — дополнительные услуги. Контакты: Telegram-бот @bayrkcoo_bot, WhatsApp +7 700 030 49 42, сайт bayrk.kz.'),
  ('brand', 'Визуальный стиль',
   'Премиальный чёрно-белый минимализм. Чёрный фон, белая крупная типографика, много воздуха, тонкие линии-разделители, без ярких цветов и стоковых фото. Логотип-вордмарк BAYRK & CO.')
) as v(kind, title, content)
where not exists (select 1 from knowledge k where k.title = v.title);
