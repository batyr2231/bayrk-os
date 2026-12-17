-- BAYRK OS — схема базы данных и общей памяти агентов (Postgres 15+ / Supabase)
-- Применение: Supabase Dashboard → SQL Editor (весь файл целиком), затем seed.sql.
-- Файл идемпотентен для «чистой» базы; повторный запуск на заполненной базе безопасен
-- для таблиц (if not exists) и функций (create or replace).

-- ═════════════════════════ Настройки системы (одна строка) ═════════════════════════
create table if not exists settings (
  id                 int primary key default 1 check (id = 1),
  auto_mode          boolean not null default false,  -- false = ручное согласование (по умолчанию)
  automation_enabled boolean not null default false,  -- планировщик сам запускает задачи
  halted             boolean not null default false,  -- аварийная остановка
  daily_limit_usd    numeric(10,2) not null default 3.00 check (daily_limit_usd >= 0),
  monthly_limit_usd  numeric(10,2) not null default 50.00 check (monthly_limit_usd >= 0),
  posts_per_week     int not null default 4 check (posts_per_week between 1 and 14),
  production_horizon_days int not null default 7 check (production_horizon_days between 1 and 14),
  timezone           text not null default 'Asia/Almaty',
  niche              text not null default 'AI-автоматизация, CRM, Telegram-боты и веб-разработка для бизнеса в Казахстане',
  brand              jsonb not null default '{}'::jsonb,
  competitors        text[] not null default '{}',
  ig_ai_label        boolean not null default false,  -- передавать is_ai_generated=true при публикации
  updated_at         timestamptz not null default now()
);

-- ═════════════════════════ Агенты ═════════════════════════
create table if not exists agents (
  id              text primary key
                  check (id in ('manager','research','strategy','content','design','publishing','analytics','sales')),
  name            text not null,
  enabled         boolean not null default true,
  status          text not null default 'idle' check (status in ('idle','working','error','disabled','blocked')),
  status_detail   text,
  current_task_id uuid,
  model           text not null default 'claude-sonnet-5-5',
  last_run_at     timestamptz,
  last_error      text,
  updated_at      timestamptz not null default now()
);

-- ═════════════════════════ Очередь задач ═════════════════════════
create table if not exists tasks (
  id           uuid primary key default gen_random_uuid(),
  type         text not null check (type in ('monthly_plan','plan_review','content_pipeline','research',
                                              'publish','analytics_sync','analytics_report','sales_inbound')),
  status       text not null default 'queued' check (status in ('queued','running','done','failed','cancelled')),
  agent_id     text references agents(id),
  title        text not null,
  input        jsonb not null default '{}'::jsonb,
  output       jsonb,
  error        text,
  parent_id    uuid references tasks(id) on delete set null,
  requested_by text not null default 'system',
  dedupe_key   text,                                   -- защита от двойной постановки плановых задач
  run_after    timestamptz not null default now(),
  attempts     int not null default 0,
  created_at   timestamptz not null default now(),
  started_at   timestamptz,
  finished_at  timestamptz
);
create index if not exists tasks_status_idx on tasks (status, run_after);
create index if not exists tasks_created_idx on tasks (created_at desc);
create unique index if not exists tasks_dedupe_idx on tasks (dedupe_key) where dedupe_key is not null;

-- Атомарный захват задачи (несколько воркеров не возьмут одну задачу). Во время остановки — ничего.
create or replace function claim_next_task() returns setof tasks
language plpgsql as $$
declare t tasks;
begin
  if (select halted from settings where id = 1) then return; end if;
  select * into t from tasks
   where status = 'queued' and run_after <= now()
   order by created_at
   for update skip locked
   limit 1;
  if not found then return; end if;
  update tasks set status = 'running', started_at = now(), attempts = attempts + 1
   where id = t.id returning * into t;
  return next t;
end $$;

-- ═════════════════════════ Общая база знаний ═════════════════════════
create table if not exists knowledge (
  id           uuid primary key default gen_random_uuid(),
  kind         text not null check (kind in ('brand','audience','trend','competitor','strategy',
                                             'learning','faq','feedback','case')),
  title        text not null,
  content      text not null,
  data         jsonb,
  source_agent text,
  task_id      uuid references tasks(id) on delete set null,
  pinned       boolean not null default false,
  verified     boolean not null default false,  -- для kind='case': подтверждённый реальный кейс (вносит только администратор)
  expires_at   timestamptz,
  created_at   timestamptz not null default now(),
  constraint case_only_from_admin check (kind <> 'case' or source_agent = 'admin')
);
create index if not exists knowledge_kind_idx on knowledge (kind, created_at desc);

-- ═════════════════════════ Контент-план на 30 дней ═════════════════════════
create table if not exists content_plans (
  id               uuid primary key default gen_random_uuid(),
  status           text not null default 'active' check (status in ('active','archived')),
  period_start     date not null,
  period_end       date not null,
  strategy_summary text not null,
  pillars          jsonb not null default '[]'::jsonb,
  revision         int not null default 0,
  last_review_at   timestamptz,
  last_review_summary text,
  task_id          uuid references tasks(id) on delete set null,
  created_at       timestamptz not null default now(),
  check (period_end >= period_start)
);
create unique index if not exists content_plans_one_active on content_plans ((status)) where status = 'active';

create table if not exists plan_items (
  id          uuid primary key default gen_random_uuid(),
  plan_id     uuid not null references content_plans(id) on delete cascade,
  planned_at  timestamptz not null,
  format      text not null check (format in ('post','carousel','story','reel')),
  pillar      text not null,
  topic       text not null,
  angle       text not null,
  goal        text not null check (goal in ('reach','trust','engagement','leads')),
  status      text not null default 'planned' check (status in ('planned','producing','produced','skipped','cancelled')),
  producing_task_id uuid,
  content_id  uuid,
  notes       text,             -- причина изменения при еженедельной корректировке
  revised_at  timestamptz,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists plan_items_plan_idx on plan_items (plan_id, planned_at);

-- Атомарно берёт пункты плана в производство (до p_until), чтобы два конвейера не делали одно и то же.
create or replace function claim_plan_items(p_task uuid, p_until timestamptz, p_limit int)
returns setof plan_items language plpgsql as $$
begin
  return query
  update plan_items pi set status = 'producing', producing_task_id = p_task, updated_at = now()
   where pi.id in (
     select i.id from plan_items i join content_plans p on p.id = i.plan_id
      where p.status = 'active' and i.status = 'planned'
        and i.planned_at <= p_until and i.planned_at > now() + interval '1 hour'
      order by i.planned_at
      for update of i skip locked
      limit p_limit)
  returning pi.*;
end $$;

-- ═════════════════════════ Контент ═════════════════════════
create table if not exists content_items (
  id             uuid primary key default gen_random_uuid(),
  task_id        uuid references tasks(id) on delete set null,
  plan_item_id   uuid references plan_items(id) on delete set null,
  format         text not null default 'post' check (format in ('post','carousel','story','reel')),
  status         text not null default 'draft'
                 check (status in ('draft','pending_approval','approved','publishing','published','rejected','failed')),
  pillar         text,
  topic          text not null,
  hook           text,
  caption        text,
  hashtags       text[] not null default '{}',
  slides         jsonb not null default '[]'::jsonb,
  reel_script    jsonb,
  story_frames   jsonb,
  design         jsonb,
  media_urls     text[] not null default '{}',
  fact_check     jsonb,                              -- результат автоматической проверки фактов
  qa_score       int,
  qa_notes       text,
  scheduled_at   timestamptz,
  published_at   timestamptz,
  ig_media_id    text,
  ig_permalink   text,
  -- Публикация без дублей: единицы публикации с контейнерами Instagram и фазами,
  -- аренда (lease) на время публикации, чтобы при сбое воркера продолжить, а не начать заново.
  publish_units  jsonb not null default '[]'::jsonb,
  publish_lease_owner text,
  publish_lease_until timestamptz,
  publish_attempts int not null default 0,
  error          text,
  approved_by    text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index if not exists content_status_idx on content_items (status, scheduled_at);
create unique index if not exists content_ig_media_unique on content_items (ig_media_id) where ig_media_id is not null;
create unique index if not exists content_plan_item_unique on content_items (plan_item_id);  -- NULL допускается многократно

alter table plan_items drop constraint if exists plan_items_content_fk;
alter table plan_items add constraint plan_items_content_fk foreign key (content_id) references content_items(id) on delete set null;

-- Захват публикации: одобренное с наступившим временем ИЛИ «зависшая» публикация с истёкшей арендой
-- (воркер упал посреди публикации). Во время аварийной остановки ничего не выдаёт.
create or replace function claim_publication(p_owner text, p_lease_seconds int default 180)
returns setof content_items language plpgsql as $$
declare c content_items;
begin
  if (select halted from settings where id = 1) then return; end if;
  select * into c from content_items
   where (status = 'approved' and scheduled_at <= now())
      or (status = 'publishing' and (publish_lease_until is null or publish_lease_until < now()))
   order by scheduled_at nulls first
   for update skip locked
   limit 1;
  if not found then return; end if;
  update content_items set status = 'publishing', publish_lease_owner = p_owner,
         publish_lease_until = now() + make_interval(secs => p_lease_seconds),
         publish_attempts = publish_attempts + 1, updated_at = now()
   where id = c.id returning * into c;
  return next c;
end $$;

-- Продление аренды. false → аренду перехватил другой воркер или статус изменился: публикацию прекратить.
create or replace function renew_publication_lease(p_id uuid, p_owner text, p_lease_seconds int default 180)
returns boolean language sql as $$
  with u as (
    update content_items set publish_lease_until = now() + make_interval(secs => p_lease_seconds)
     where id = p_id and status = 'publishing' and publish_lease_owner = p_owner
    returning 1)
  select exists (select 1 from u);
$$;

-- ═════════════════════════ Instagram статистика ═════════════════════════
create table if not exists ig_account_daily (
  day        date primary key,
  followers  int,
  views      int,
  reach      int,
  interactions int,
  accounts_engaged int,
  raw        jsonb,
  created_at timestamptz not null default now()
);

create table if not exists ig_media_stats (
  ig_media_id  text primary key,
  content_id   uuid references content_items(id) on delete set null,
  media_type   text,
  caption      text,
  permalink    text,
  posted_at    timestamptz,
  like_count   int,
  comments_count int,
  views        int,
  reach        int,
  saved        int,
  shares       int,
  reposts      int,
  total_interactions int,
  raw          jsonb,
  updated_at   timestamptz not null default now()
);

-- ═════════════════════════ Входящие и лиды ═════════════════════════
create table if not exists inbound_messages (
  id          uuid primary key default gen_random_uuid(),
  channel     text not null check (channel in ('instagram_dm','instagram_comment')),
  external_id text unique,
  sender_id   text,
  sender_username text,
  media_id    text,
  text        text,
  direction   text not null default 'in' check (direction in ('in','out')),
  processed   boolean not null default false,
  created_at  timestamptz not null default now()
);

create table if not exists leads (
  id          uuid primary key default gen_random_uuid(),
  inbound_id  uuid unique references inbound_messages(id) on delete set null,  -- один лид на одно обращение
  source      text not null,
  sender_id   text,
  username    text,
  name        text,
  message     text,
  intent      text,
  service     text,
  budget      text,
  score       int check (score between 0 and 100),
  summary     text,
  suggested_reply text,
  status      text not null default 'new' check (status in ('new','sent_to_telegram','contacted','won','lost','spam')),
  telegram_message_id bigint,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- ═════════════════════════ Расходы AI API и резервирование бюджета ═════════════════════════
create table if not exists api_usage (
  id                 bigserial primary key,
  reservation_id     uuid unique,              -- идемпотентное закрытие резерва
  agent_id           text,
  task_id            uuid,
  model              text not null,
  input_tokens       int not null default 0,
  output_tokens      int not null default 0,
  cache_write_tokens int not null default 0,
  cache_read_tokens  int not null default 0,
  web_searches       int not null default 0,
  cost_usd           numeric(12,6) not null default 0 check (cost_usd >= 0),
  estimated          boolean not null default false,  -- true: ответа не было (обрыв/таймаут), записана оценка
  created_at         timestamptz not null default now()
);
create index if not exists api_usage_created_idx on api_usage (created_at desc);

-- Резервы: оценка максимальной стоимости запроса, который сейчас выполняется.
create table if not exists budget_reservations (
  id          uuid primary key default gen_random_uuid(),
  agent_id    text,
  task_id     uuid,
  model       text not null,
  amount_usd  numeric(12,6) not null check (amount_usd >= 0),
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null
);

create or replace function spend_summary(tz text default 'Asia/Almaty')
returns table (today_usd numeric, month_usd numeric, reserved_usd numeric)
language sql stable as $$
  select
    coalesce((select sum(cost_usd) from api_usage
               where created_at > now() - interval '2 days'
                 and (created_at at time zone tz)::date = (now() at time zone tz)::date), 0),
    coalesce((select sum(cost_usd) from api_usage
               where created_at > now() - interval '32 days'
                 and date_trunc('month', created_at at time zone tz) = date_trunc('month', now() at time zone tz)), 0),
    coalesce((select sum(amount_usd) from budget_reservations where expires_at > now()), 0);
$$;

-- Атомарное резервирование: все проверки и вставка резерва под одной блокировкой,
-- поэтому параллельные запросы не могут вместе превысить лимит.
-- Ошибки: BUD01 — дневной лимит, BUD02 — месячный, BUD03 — аварийная остановка.
create or replace function reserve_budget(p_agent text, p_task uuid, p_model text, p_amount numeric, p_ttl_seconds int default 900)
returns uuid language plpgsql as $$
declare
  s settings;
  spent record;
  rid uuid;
begin
  if p_amount < 0 then raise exception 'amount must be >= 0'; end if;
  perform pg_advisory_xact_lock(hashtext('bayrk_os_budget'));
  select * into s from settings where id = 1;
  if s.halted then
    raise exception 'Работа агентов остановлена' using errcode = 'BUD03';
  end if;
  delete from budget_reservations where expires_at <= now();
  select * into spent from spend_summary(s.timezone);
  if spent.today_usd + spent.reserved_usd + p_amount > s.daily_limit_usd then
    raise exception 'Дневной лимит AI API: потрачено $%, в резерве $%, нужно $%, лимит $%',
      round(spent.today_usd, 4), round(spent.reserved_usd, 4), round(p_amount, 4), s.daily_limit_usd
      using errcode = 'BUD01';
  end if;
  if spent.month_usd + spent.reserved_usd + p_amount > s.monthly_limit_usd then
    raise exception 'Месячный лимит AI API: потрачено $%, в резерве $%, нужно $%, лимит $%',
      round(spent.month_usd, 4), round(spent.reserved_usd, 4), round(p_amount, 4), s.monthly_limit_usd
      using errcode = 'BUD02';
  end if;
  insert into budget_reservations (agent_id, task_id, model, amount_usd, expires_at)
  values (p_agent, p_task, p_model, p_amount, now() + make_interval(secs => p_ttl_seconds))
  returning id into rid;
  return rid;
end $$;

-- Закрытие резерва фактической стоимостью: удаление резерва и запись расхода в одной транзакции.
-- Повторный вызов с тем же резервом ничего не дублирует.
create or replace function settle_budget(
  p_reservation uuid, p_agent text, p_task uuid, p_model text,
  p_input int, p_output int, p_cache_write int, p_cache_read int, p_searches int, p_cost numeric,
  p_estimated boolean default false)
returns void language plpgsql as $$
begin
  perform pg_advisory_xact_lock(hashtext('bayrk_os_budget'));
  delete from budget_reservations where id = p_reservation;
  insert into api_usage (reservation_id, agent_id, task_id, model, input_tokens, output_tokens,
                         cache_write_tokens, cache_read_tokens, web_searches, cost_usd, estimated)
  values (p_reservation, p_agent, p_task, p_model, p_input, p_output, p_cache_write, p_cache_read, p_searches, p_cost, p_estimated)
  on conflict (reservation_id) do nothing;
end $$;

create or replace function release_budget(p_reservation uuid) returns void
language sql as $$ delete from budget_reservations where id = p_reservation; $$;

-- ═════════════════════════ Защита входа от перебора ═════════════════════════
create table if not exists auth_attempts (
  key          text primary key,          -- 'ip:<адрес>' или '__global__'
  failures     int not null default 0,
  window_start timestamptz not null default now(),
  lock_level   int not null default 0,
  locked_until timestamptz,
  updated_at   timestamptz not null default now()
);

-- Вызывается ДО проверки пароля: попытка сразу засчитывается как неудачная, поэтому
-- параллельные запросы не обходят лимит. При успехе auth_success сбрасывает счётчик ключа.
-- Лимиты: 5 попыток на IP за 15 мин → блокировка 15 мин, далее ×2 (до 24 ч);
-- 30 неудачных попыток со всех IP за час → общая блокировка входа на 15 мин.
create or replace function auth_begin(p_key text)
returns table (allowed boolean, retry_after_s int)
language plpgsql as $$
declare r auth_attempts; g auth_attempts;
begin
  insert into auth_attempts (key) values (p_key) on conflict (key) do nothing;
  insert into auth_attempts (key) values ('__global__') on conflict (key) do nothing;
  select * into g from auth_attempts where key = '__global__' for update;
  select * into r from auth_attempts where key = p_key for update;

  if g.locked_until is not null and g.locked_until > now() then
    return query select false, ceil(extract(epoch from g.locked_until - now()))::int; return;
  end if;
  if r.locked_until is not null and r.locked_until > now() then
    return query select false, ceil(extract(epoch from r.locked_until - now()))::int; return;
  end if;

  if r.window_start < now() - interval '15 minutes' then
    r.failures := 0; r.window_start := now();
  end if;
  if g.window_start < now() - interval '1 hour' then
    g.failures := 0; g.window_start := now();
  end if;
  r.failures := r.failures + 1;
  g.failures := g.failures + 1;

  if r.failures > 5 then
    update auth_attempts set failures = 0, window_start = now(), lock_level = r.lock_level + 1,
           locked_until = now() + least(interval '24 hours', interval '15 minutes' * power(2, r.lock_level)),
           updated_at = now()
     where key = p_key returning * into r;
    return query select false, ceil(extract(epoch from r.locked_until - now()))::int; return;
  end if;
  if g.failures > 30 then
    update auth_attempts set failures = 0, window_start = now(), locked_until = now() + interval '15 minutes', updated_at = now()
     where key = '__global__';
    return query select false, 900; return;
  end if;

  update auth_attempts set failures = r.failures, window_start = r.window_start, updated_at = now() where key = p_key;
  update auth_attempts set failures = g.failures, window_start = g.window_start, updated_at = now() where key = '__global__';
  return query select true, 0;
end $$;

create or replace function auth_success(p_key text) returns void
language sql as $$
  update auth_attempts set failures = 0, lock_level = 0, locked_until = null, updated_at = now() where key = p_key;
  update auth_attempts set failures = greatest(failures - 1, 0), updated_at = now() where key = '__global__';
$$;

-- ═════════════════════════ История действий ═════════════════════════
create table if not exists agent_events (
  id         bigserial primary key,
  agent_id   text,
  task_id    uuid,
  level      text not null default 'info' check (level in ('info','success','warn','error')),
  message    text not null,
  data       jsonb,
  created_at timestamptz not null default now()
);
create index if not exists agent_events_created_idx on agent_events (created_at desc);

-- ═════════════════════════ Статус воркера и интеграций ═════════════════════════
create table if not exists system_status (
  key        text primary key,
  ok         boolean not null default false,
  detail     text,
  data       jsonb,
  updated_at timestamptz not null default now()
);

-- ═════════════════════════ Безопасность ═════════════════════════
-- Доступ только через service role (воркер и серверная часть панели). Анонимный ключ ничего не видит.
do $$ declare t text;
begin
  foreach t in array array['settings','agents','tasks','knowledge','content_plans','plan_items','content_items',
    'ig_account_daily','ig_media_stats','inbound_messages','leads','api_usage','budget_reservations',
    'auth_attempts','agent_events','system_status']
  loop execute format('alter table %I enable row level security', t); end loop;
end $$;

-- Функции вызываются только service role
do $$ declare f text;
begin
  foreach f in array array['claim_next_task()','claim_plan_items(uuid,timestamptz,int)','claim_publication(text,int)',
    'renew_publication_lease(uuid,text,int)','spend_summary(text)','reserve_budget(text,uuid,text,numeric,int)',
    'settle_budget(uuid,text,uuid,text,int,int,int,int,int,numeric,boolean)','release_budget(uuid)','auth_begin(text)','auth_success(text)']
  loop
    execute format('revoke all on function %s from public', f);
    if exists (select 1 from pg_roles where rolname = 'anon') then execute format('revoke all on function %s from anon', f); end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then execute format('revoke all on function %s from authenticated', f); end if;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f); end if;
  end loop;
end $$;

-- ═════════════════════════ Хранилище для изображений ═════════════════════════
-- Instagram скачивает медиа по публичному URL, поэтому bucket публичный (только чтение).
insert into storage.buckets (id, name, public)
values ('content', 'content', true)
on conflict (id) do nothing;
