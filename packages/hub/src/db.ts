import Database from 'better-sqlite3';

export type Db = Database.Database;

/**
 * Открывает БД Hub. `:memory:` — для тестов; файл — для реального Hub.
 * WAL включается только на файле: в памяти он не нужен.
 */
export function openDatabase(file: string): Db {
  const db = new Database(file);
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  if (file !== ':memory:') {
    db.pragma('journal_mode = WAL');
  }
  return db;
}
