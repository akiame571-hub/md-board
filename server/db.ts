import { mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import Database from 'better-sqlite3'

export interface Paste {
  id: string
  title: string
  model_tag: string
  content: string
  created_at: string
  views: number
}

type NewPaste = Omit<Paste, 'views'>

export function openDatabase(dbPath = process.env.DB_PATH || resolve('data/md-board.db')) {
  mkdirSync(dirname(dbPath), { recursive: true })
  const sqlite = new Database(dbPath)
  sqlite.pragma('journal_mode = WAL')
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS pastes (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      model_tag TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      views INTEGER NOT NULL DEFAULT 0
    )
  `)

  const insert = sqlite.prepare<NewPaste>(`
    INSERT INTO pastes (id, title, model_tag, content, created_at)
    VALUES (@id, @title, @model_tag, @content, @created_at)
    ON CONFLICT(id) DO NOTHING
  `)
  const find = sqlite.prepare<[string], Paste>('SELECT * FROM pastes WHERE id = ?')
  const increment = sqlite.prepare<[string], Paste>(
    'UPDATE pastes SET views = views + 1 WHERE id = ? RETURNING *',
  )

  return {
    createPaste(paste: NewPaste) {
      return insert.run(paste).changes === 1
    },
    getPasteById(id: string) {
      return find.get(id)
    },
    getPasteAndIncrementViews(id: string) {
      return increment.get(id)
    },
    close() {
      sqlite.close()
    },
  }
}
