import { env } from "../config.js";
import { db, q } from "../db.js";

/** Загрузка файла в публичный bucket Supabase Storage (с повторами). Instagram забирает медиа по этому URL. */
export async function uploadPublic(path: string, data: Buffer, contentType: string): Promise<string> {
  await q(`storage upload ${path}`, () => db.storage.from(env.STORAGE_BUCKET).upload(path, data, { contentType, upsert: true }) as any);
  return db.storage.from(env.STORAGE_BUCKET).getPublicUrl(path).data.publicUrl;
}
