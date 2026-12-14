/** The monitor's storage on Cloudflare D1: one small key-value table (web/migrations/0006_monitor.sql). */
import type { Storage } from './snapshot';

interface Statement {
  bind(...values: unknown[]): Statement;
  first<T = Record<string, unknown>>(col?: string): Promise<T | null>;
  run(): Promise<unknown>;
}
export interface Db {
  prepare(sql: string): Statement;
}

const ready = new WeakSet<Db>();

export function d1Storage(db: Db): Storage {
  const ensure = async () => {
    if (ready.has(db)) return;
    await db
      .prepare('CREATE TABLE IF NOT EXISTS monitor_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated INTEGER NOT NULL)')
      .run();
    ready.add(db);
  };
  return {
    async get(key) {
      await ensure();
      return db.prepare('SELECT value FROM monitor_kv WHERE key = ?').bind(key).first<string>('value');
    },
    async put(key, value) {
      await ensure();
      await db
        .prepare(
          'INSERT INTO monitor_kv (key, value, updated) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated = excluded.updated',
        )
        .bind(key, value, Math.floor(Date.now() / 1000))
        .run();
    },
  };
}
