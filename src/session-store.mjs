import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_SESSIONS_FILE = path.join(
  os.homedir(),
  '.config',
  'gemini-desktop-ctl',
  'acp-sessions.json'
);

export class SessionStore {
  constructor(filePath = process.env.GEMINI_ACP_SESSIONS_FILE || DEFAULT_SESSIONS_FILE) {
    this.filePath = filePath;
    this.data = this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (parsed && typeof parsed.sessions === 'object') return parsed;
      }
    } catch {}
    return { version: 1, sessions: {} };
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2));
    } catch {}
  }

  get(sessionId) {
    return this.data.sessions[sessionId] || null;
  }

  findByChatTitle(title) {
    if (!title) return null;
    const q = String(title).trim().toLowerCase();
    for (const s of Object.values(this.data.sessions)) {
      if (s.chatTitle && s.chatTitle.toLowerCase() === q) return s;
    }
    return null;
  }

  upsert(session) {
    const now = new Date().toISOString();
    const existing = this.data.sessions[session.id] || {};
    const merged = {
      ...existing,
      ...session,
      createdAt: existing.createdAt || session.createdAt || now,
      updatedAt: now,
    };
    this.data.sessions[session.id] = merged;
    this._save();
    return merged;
  }

  list() {
    return Object.values(this.data.sessions).sort((a, b) =>
      String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    );
  }
}
