/**
 * Локальная замена Supabase для сквозных тестов: подмножество PostgREST поверх НАСТОЯЩЕГО Postgres
 * (та же схема и функции, что в supabase/migrations) + Storage (файлы на диске).
 *
 * Строгий режим: неподдерживаемый оператор фильтра → ошибка 400 (чтобы тест не «проходил» случайно).
 * Fault injection: POST /__faults { table, method, count, status } — следующие count запросов к таблице
 * получат ошибку status (проверка обработки ошибок записи).
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import pg from "pg";

const PORT = Number(process.env.MOCK_SUPABASE_PORT ?? 54321);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 20, options: "-c TimeZone=UTC" });
const STORAGE_DIR = process.env.MOCK_STORAGE_DIR ?? "/tmp/bayrk-storage";
fs.mkdirSync(STORAGE_DIR, { recursive: true });

const faults = [];
export const stats = { requests: 0, faultsServed: 0 };

const qi = (s) => {
  if (!/^[a-z_][a-z0-9_]*$/i.test(s)) throw httpErr(400, "PGRST100", `bad identifier ${s}`);
  return `"${s}"`;
};
function httpErr(status, code, message) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  return e;
}

function splitTop(s, sep = ",") {
  const out = [];
  let depth = 0, quote = false, cur = "";
  for (const ch of s) {
    if (ch === '"') quote = !quote;
    if (!quote && ch === "(") depth++;
    if (!quote && ch === ")") depth--;
    if (!quote && depth === 0 && ch === sep) { out.push(cur); cur = ""; continue; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

const unq = (v) => (v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1) : v);

/** col=op.value → SQL */
function cond(col, expr, params) {
  let negate = false;
  if (expr.startsWith("not.")) { negate = true; expr = expr.slice(4); }
  const dot = expr.indexOf(".");
  const op = expr.slice(0, dot);
  const val = expr.slice(dot + 1);
  const c = qi(col);
  let sql;
  const p = (v) => { params.push(v); return `$${params.length}`; };
  switch (op) {
    case "eq": sql = `${c}::text = ${p(unq(val))}`; break;
    case "neq": sql = `${c}::text <> ${p(unq(val))}`; break;
    case "gt": sql = `${c} > ${p(unq(val))}`; break;
    case "gte": sql = `${c} >= ${p(unq(val))}`; break;
    case "lt": sql = `${c} < ${p(unq(val))}`; break;
    case "lte": sql = `${c} <= ${p(unq(val))}`; break;
    case "is":
      if (val === "null") sql = `${c} is null`;
      else if (val === "true") sql = `${c} is true`;
      else if (val === "false") sql = `${c} is false`;
      else throw httpErr(400, "PGRST100", `is.${val}`);
      break;
    case "in": {
      const items = splitTop(val.replace(/^\(/, "").replace(/\)$/, "")).map(unq);
      sql = `${c}::text = any(${p(items)}::text[])`;
      break;
    }
    default:
      throw httpErr(400, "PGRST100", `unsupported operator ${op}`);
  }
  return negate ? `not (${sql})` : sql;
}

function logic(kind, inner, params) {
  const parts = splitTop(inner.replace(/^\(/, "").replace(/\)$/, "")).map((part) => {
    const m = part.match(/^(and|or)\((.*)\)$/);
    if (m) return `(${logic(m[1], `(${m[2]})`, params)})`;
    const d1 = part.indexOf(".");
    return cond(part.slice(0, d1), part.slice(d1 + 1), params);
  });
  return parts.join(kind === "and" ? " and " : " or ");
}

function parseQuery(url, params) {
  const where = [];
  let select = "*", order = [], limit = null, offset = null, onConflict = null, columns = null;
  for (const [k, v] of url.searchParams) {
    if (k === "select") select = v;
    else if (k === "order") order = v.split(",");
    else if (k === "limit") limit = Number(v);
    else if (k === "offset") offset = Number(v);
    else if (k === "on_conflict") onConflict = v;
    else if (k === "columns") columns = v.split(",").map((c) => c.replace(/"/g, ""));
    else if (k === "or" || k === "and") where.push(`(${logic(k, v, params)})`);
    else where.push(cond(k, v, params));
  }
  const selectSql = select === "*" ? "*" : select.split(",").map((c) => qi(c.trim())).join(",");
  const orderSql = order.length
    ? " order by " + order.map((o) => {
        const [col, dir, nulls] = o.split(".");
        return `${qi(col)} ${dir === "desc" ? "desc" : "asc"}${nulls === "nullsfirst" ? " nulls first" : nulls === "nullslast" ? " nulls last" : ""}`;
      }).join(",")
    : "";
  return { where: where.length ? ` where ${where.join(" and ")}` : "", selectSql, orderSql, limit, offset, onConflict, columns, select };
}

async function pkOf(client, table) {
  const r = await client.query(
    `select a.attname from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
     where i.indrelid = $1::regclass and i.indisprimary`, [table]);
  return r.rows.map((x) => x.attname);
}

const prefer = (req) => (req.headers["prefer"] ?? "").toString();
const wantsObject = (req) => (req.headers["accept"] ?? "").toString().startsWith("application/vnd.pgrst.object+json");

async function handleTable(req, url, table, body) {
  const params = [];
  const q = parseQuery(url, params);
  const t = qi(table);
  const ret = prefer(req).includes("return=representation");
  const client = await pool.connect();
  try {
    let sql, rows;
    if (req.method === "GET" || req.method === "HEAD") {
      sql = `select ${q.selectSql} from ${t}${q.where}${q.orderSql}${q.limit != null ? ` limit ${q.limit}` : ""}${q.offset != null ? ` offset ${q.offset}` : ""}`;
      rows = (await client.query(`select coalesce(json_agg(x), '[]'::json) as j from (${sql}) x`, params)).rows[0].j;
      let total = rows.length;
      if (prefer(req).includes("count=exact")) {
        total = Number((await client.query(`select count(*) from ${t}${q.where}`, params)).rows[0].count);
      }
      return { rows, total };
    }
    if (req.method === "POST") {
      const arr = Array.isArray(body) ? body : [body];
      const cols = q.columns ?? [...new Set(arr.flatMap((o) => Object.keys(o)))];
      const colSql = cols.map(qi).join(",");
      params.push(JSON.stringify(arr));
      let conflict = "";
      const pr = prefer(req);
      if (pr.includes("resolution=")) {
        const target = q.onConflict ? q.onConflict.split(",") : await pkOf(client, table);
        conflict = pr.includes("ignore-duplicates")
          ? ` on conflict (${target.map(qi).join(",")}) do nothing`
          : ` on conflict (${target.map(qi).join(",")}) do update set ${cols.filter((c) => !target.includes(c)).map((c) => `${qi(c)} = excluded.${qi(c)}`).join(",") || `${qi(target[0])} = excluded.${qi(target[0])}`}`;
      }
      sql = `insert into ${t} (${colSql}) select ${colSql} from json_populate_recordset(null::${t}, $${params.length}::json)${conflict} returning ${q.selectSql}`;
      rows = (await client.query(`with r as (${sql}) select coalesce(json_agg(r), '[]'::json) as j from r`, params)).rows[0].j;
      return { rows: ret ? rows : null, status: 201, total: rows.length };
    }
    if (req.method === "PATCH") {
      const cols = Object.keys(body);
      params.push(JSON.stringify(body));
      const pi = params.length;
      sql = `update ${t} set (${cols.map(qi).join(",")}) = (select ${cols.map(qi).join(",")} from json_populate_record(null::${t}, $${pi}::json))${q.where} returning ${q.selectSql}`;
      rows = (await client.query(`with r as (${sql}) select coalesce(json_agg(r), '[]'::json) as j from r`, params)).rows[0].j;
      return { rows: ret ? rows : null, status: ret ? 200 : 204, total: rows.length };
    }
    if (req.method === "DELETE") {
      sql = `delete from ${t}${q.where} returning ${q.selectSql}`;
      rows = (await client.query(`with r as (${sql}) select coalesce(json_agg(r), '[]'::json) as j from r`, params)).rows[0].j;
      return { rows: ret ? rows : null, status: ret ? 200 : 204, total: rows.length };
    }
    throw httpErr(405, "PGRST", "method");
  } finally {
    client.release();
  }
}

async function handleRpc(fn, body) {
  const client = await pool.connect();
  try {
    const meta = await client.query(
      `select p.proretset, p.prorettype::regtype::text as rettype, t.typtype,
              coalesce(p.proargnames, '{}') as names, coalesce(p.proargmodes::text[], '{}') as modes,
              array(select format_type(x, null) from unnest(p.proargtypes) x) as types
         from pg_proc p join pg_type t on t.oid = p.prorettype where p.proname = $1 and p.pronamespace = 'public'::regnamespace`,
      [fn],
    );
    if (!meta.rows.length) throw httpErr(404, "PGRST202", `function ${fn} not found`);
    const m = meta.rows[0];
    const inNames = m.names.filter((_, i) => !m.modes.length || m.modes[i] === "i");
    const params = [];
    const args = inNames
      .filter((n) => body && Object.prototype.hasOwnProperty.call(body, n))
      .map((n) => {
        const idx = inNames.indexOf(n);
        return `${qi(n)} => ($1::jsonb->>'${n}')::${m.types[idx]}`;
      });
    if (args.length) params.push(JSON.stringify(body));
    await client.query("begin");
    let result;
    try {
      const call = `${qi(fn)}(${args.join(",")})`;
      if (m.proretset || m.typtype === "c") {
        result = (await client.query(`select coalesce(json_agg(x), '[]'::json) as j from ${call} x`, params)).rows[0].j;
        if (!m.proretset) result = result[0] ?? null;
      } else if (m.rettype === "void") {
        await client.query(`select ${call}`, params);
        result = null;
      } else {
        result = (await client.query(`select to_json(${call}) as j`, params)).rows[0].j;
      }
      await client.query("commit");
    } catch (e) {
      await client.query("rollback");
      throw e;
    }
    return result;
  } finally {
    client.release();
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(body === undefined || body === null ? "" : typeof body === "string" ? body : JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  stats.requests++;
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    if (url.pathname === "/__faults" && req.method === "POST") {
      faults.push(JSON.parse((await readBody(req)).toString()));
      return send(res, 200, { ok: true, pending: faults.length });
    }
    if (url.pathname === "/__faults" && req.method === "DELETE") {
      faults.length = 0;
      return send(res, 200, { ok: true });
    }
    if (url.pathname === "/__stats") return send(res, 200, { ...stats, faults });

    // ── Storage ──
    let m = url.pathname.match(/^\/storage\/v1\/object\/public\/([^/]+)\/(.+)$/);
    if (m && req.method === "GET") {
      const f = path.join(STORAGE_DIR, m[1], decodeURIComponent(m[2]));
      if (!fs.existsSync(f)) return send(res, 404, { error: "not found" });
      res.writeHead(200, { "content-type": "image/jpeg" });
      return res.end(fs.readFileSync(f));
    }
    m = url.pathname.match(/^\/storage\/v1\/object\/([^/]+)\/(.+)$/);
    if (m && (req.method === "POST" || req.method === "PUT")) {
      const fault = faults.findIndex((f) => f.table === "storage" && f.count > 0);
      if (fault >= 0) { faults[fault].count--; stats.faultsServed++; return send(res, faults[fault].status ?? 503, { message: "injected storage fault", statusCode: String(faults[fault].status ?? 503) }); }
      const raw = await readBody(req);
      let data = raw;
      const ct = req.headers["content-type"] ?? "";
      if (ct.startsWith("multipart/form-data")) {
        const boundary = "--" + ct.split("boundary=")[1];
        const parts = raw.toString("latin1").split(boundary);
        const filePart = parts.find((p) => p.includes("Content-Type") && !p.includes('name="cacheControl"')) ?? parts[1];
        const start = filePart.indexOf("\r\n\r\n") + 4;
        data = Buffer.from(filePart.slice(start, filePart.lastIndexOf("\r\n")), "latin1");
      }
      const f = path.join(STORAGE_DIR, m[1], decodeURIComponent(m[2]));
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, data);
      return send(res, 200, { Key: `${m[1]}/${m[2]}`, Id: m[2] });
    }

    // ── REST ──
    m = url.pathname.match(/^\/rest\/v1\/(rpc\/)?([a-z_]+)$/);
    if (!m) return send(res, 404, { message: "not found" });
    const name = m[2];
    const fi = faults.findIndex((f) => f.count > 0 && (f.table === name || f.table === "*") && (!f.method || f.method === req.method));
    if (fi >= 0) {
      faults[fi].count--;
      stats.faultsServed++;
      return send(res, faults[fi].status ?? 503, { code: "", message: faults[fi].message ?? "injected fault: service unavailable", details: null, hint: null });
    }
    const raw = await readBody(req);
    const body = raw.length ? JSON.parse(raw.toString("utf8")) : null;
    if (m[1]) {
      const result = await handleRpc(name, body);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(result)); // скаляр тоже как JSON, как в PostgREST
    }
    const r = await handleTable(req, url, name, body);
    const headers = { "content-range": `0-${Math.max(0, (r.total ?? 0) - 1)}/${r.total ?? "*"}` };
    if (req.method === "HEAD") return send(res, 200, null, headers);
    if (wantsObject(req)) {
      const rows = r.rows ?? [];
      if (rows.length !== 1) {
        return send(res, 406, { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned", details: `The result contains ${rows.length} rows`, hint: null });
      }
      return send(res, 200, rows[0], headers);
    }
    if (r.rows === null) return send(res, r.status ?? 204, null, headers);
    return send(res, r.status ?? 200, r.rows, headers);
  } catch (e) {
    const code = e.code ?? "";
    const status = e.status ?? (code === "23505" ? 409 : code === "42501" ? 403 : code.startsWith("PGRST") ? 400 : 400);
    return send(res, status, { code, message: e.message, details: e.detail ?? null, hint: e.hint ?? null });
  }
});

server.listen(PORT, () => console.log(`mock-supabase on :${PORT}`));
