#!/usr/bin/env node
/**
 * gemini-desktop-ctl-acp — Standalone ACP (Agent Client Protocol) JSON-RPC 2.0 stdio plugin
 * for gemini-desktop-ctl with persistent session resume.
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { SessionStore } from '../src/session-store.mjs';

const VERSION = '0.2.0';
const DEFAULT_GDC_BIN = process.env.GEMINI_CTL_BIN || path.join(os.homedir(), '.local', 'bin', 'gemini-desktop-ctl');

function defaultRunGdc(args, timeoutMs = 180000) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      PATH: `/opt/homebrew/bin:${path.join(os.homedir(), '.local', 'bin')}:/usr/local/bin:/usr/bin:/bin`,
    };
    execFile(
      DEFAULT_GDC_BIN,
      args,
      { encoding: 'utf8', timeout: timeoutMs, env, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error((stderr || stdout || err.message).trim()));
          return;
        }
        resolve(stdout.trim());
      }
    );
  });
}

export function extractPromptText(promptBlocks) {
  if (typeof promptBlocks === 'string') return promptBlocks;
  if (!Array.isArray(promptBlocks)) return '';
  const parts = [];
  for (const item of promptBlocks) {
    if (!item) continue;
    if (typeof item === 'string') parts.push(item);
    else if (item.type === 'text' && typeof item.text === 'string') parts.push(item.text);
    else if (item.type === 'resource' && item.resource?.text) parts.push(item.resource.text);
    else if (item.type === 'resource_link' && item.uri) parts.push(`[File: ${item.uri}]`);
  }
  return parts.join('\n').trim();
}

function cleanWindowTitle(raw) {
  return String(raw || '').replace(/^Gemini\s+[—-]\s+/i, '').trim();
}

export class GeminiDesktopAcpServer {
  constructor({
    runGdc = defaultRunGdc,
    send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n'),
    sessionsFile,
  } = {}) {
    this.runGdc = runGdc;
    this.send = send;
    this.store = new SessionStore(sessionsFile);
    this.cancelled = new Set();
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params });
  }

  respond(id, result) {
    this.send({ jsonrpc: '2.0', id, result });
  }

  respondError(id, code, message) {
    this.send({ jsonrpc: '2.0', id, error: { code, message } });
  }

  async handleRequest(msg) {
    const { id, method, params = {} } = msg;

    if (method === 'initialize') {
      return this.respond(id, {
        protocolVersion: Number(params.protocolVersion || 1),
        agentInfo: {
          name: 'gemini-desktop-acp',
          title: 'Gemini Desktop (via gemini-desktop-ctl)',
          version: VERSION,
        },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {} },
          promptCapabilities: { image: false, audio: false, embeddedContext: true },
        },
        authMethods: [],
      });
    }

    if (method === 'authenticate') {
      return this.respond(id, {});
    }

    if (method === 'session/new') {
      const sessionId = `gdc_${crypto.randomBytes(6).toString('hex')}`;
      this.store.upsert({
        id: sessionId,
        chatTitle: null,
        cwd: params.cwd || process.cwd(),
        mode: 'task',
        isNew: true,
        lastPrompt: null,
        lastReply: null,
      });
      return this.respond(id, {
        sessionId,
        modes: {
          currentModeId: 'task',
          availableModes: [
            { id: 'task', name: 'Task', description: 'Gemini Desktop Task mode' },
            { id: 'chat', name: 'Chat', description: 'Gemini Desktop Chat mode' },
          ],
        },
      });
    }

    if (method === 'session/list') {
      const saved = this.store.list();
      const seenTitles = new Set(saved.map((s) => (s.chatTitle || '').toLowerCase()).filter(Boolean));
      const sessions = saved.map((s) => ({
        sessionId: s.id,
        cwd: s.cwd || process.cwd(),
        title: s.chatTitle || s.id,
        updatedAt: s.updatedAt,
      }));

      // Also include live Gemini Desktop sidebar chats so user can resume existing desktop tabs
      try {
        const raw = await this.runGdc(['list-chats', '--json'], 20000);
        const parsed = JSON.parse(raw);
        for (const c of (parsed.chats || []).slice(0, 20)) {
          if (!c.title || seenTitles.has(c.title.toLowerCase())) continue;
          seenTitles.add(c.title.toLowerCase());
          sessions.push({
            sessionId: `title:${c.title}`,
            cwd: process.cwd(),
            title: c.title,
            updatedAt: new Date().toISOString(),
          });
        }
      } catch {}

      return this.respond(id, { sessions });
    }

    if (method === 'session/load') {
      const reqId = String(params.sessionId || '').trim();
      if (!reqId) {
        return this.respondError(id, -32602, 'sessionId is required');
      }

      let sess = this.store.get(reqId);
      if (!sess) {
        const titleCandidate = reqId.startsWith('title:') ? reqId.slice(6) : reqId;
        sess = this.store.findByChatTitle(titleCandidate) || this.store.upsert({
          id: reqId,
          chatTitle: titleCandidate,
          cwd: params.cwd || process.cwd(),
          mode: 'task',
          isNew: false,
          lastPrompt: null,
          lastReply: null,
        });
      }

      let replayReply = sess.lastReply || '';
      if (sess.chatTitle) {
        try {
          await this.runGdc(['switch-chat', sess.chatTitle, '--json'], 30000);
          const rawReply = await this.runGdc(['read-reply', '--json'], 20000);
          const parsedReply = JSON.parse(rawReply);
          if (parsedReply?.reply?.text) {
            replayReply = parsedReply.reply.text;
            this.store.upsert({ id: sess.id, lastReply: replayReply });
          }
        } catch {}
      }

      if (sess.lastPrompt) {
        this.notify('session/update', {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: sess.lastPrompt },
          },
        });
      }
      if (replayReply) {
        this.notify('session/update', {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: replayReply },
          },
        });
      }

      return this.respond(id, {
        sessionId: sess.id,
        modes: {
          currentModeId: sess.mode || 'task',
          availableModes: [
            { id: 'task', name: 'Task', description: 'Gemini Desktop Task mode' },
            { id: 'chat', name: 'Chat', description: 'Gemini Desktop Chat mode' },
          ],
        },
      });
    }

    if (method === 'session/set_mode') {
      const sess = this.store.get(params.sessionId);
      if (sess && params.modeId) {
        this.store.upsert({ id: sess.id, mode: params.modeId === 'chat' ? 'chat' : 'task' });
      }
      return this.respond(id, {});
    }

    if (method === 'session/cancel') {
      if (params.sessionId) this.cancelled.add(params.sessionId);
      if (id !== undefined) this.respond(id, {});
      return;
    }

    if (method === 'session/prompt') {
      const sess = this.store.get(params.sessionId);
      if (!sess) {
        return this.respondError(id, -32602, `Unknown sessionId: ${params.sessionId}`);
      }
      this.cancelled.delete(sess.id);
      const text = extractPromptText(params.prompt);
      if (!text) {
        return this.respond(id, { stopReason: 'end_turn' });
      }

      try {
        let replyText = '';
        let chatTitle = sess.chatTitle;

        if (sess.isNew) {
          const sendArgs = ['send', '--new-chat', '--wait', '--timeout', '180000', '--json'];
          if (sess.mode === 'chat') sendArgs.splice(2, 0, '--chat');
          sendArgs.push(text);
          const raw = await this.runGdc(sendArgs, 200000);
          const data = JSON.parse(raw);
          if (data.windowTitle) {
            chatTitle = cleanWindowTitle(data.windowTitle) || chatTitle;
          }
          if (data.status === 'awaiting_approval') {
            const labels = (data.approval?.buttons || []).map((b) => b.label).join(', ');
            replyText = `[Gemini Desktop awaiting approval: ${labels || 'Allow'}]`;
          } else {
            replyText = data.reply || `(Gemini Desktop status: ${data.status || 'completed'})`;
          }
        } else {
          if (chatTitle) {
            await this.runGdc(['switch-chat', chatTitle, '--json'], 30000);
          }
          const raw = await this.runGdc(['send', '--wait', '--timeout', '180000', '--json', text], 200000);
          const data = JSON.parse(raw);
          if (data.windowTitle && !chatTitle) {
            chatTitle = cleanWindowTitle(data.windowTitle);
          }
          if (data.status === 'awaiting_approval') {
            const labels = (data.approval?.buttons || []).map((b) => b.label).join(', ');
            replyText = `[Gemini Desktop awaiting approval: ${labels || 'Allow'}]`;
          } else {
            replyText = data.reply || `(Gemini Desktop status: ${data.status || 'completed'})`;
          }
        }

        this.store.upsert({
          id: sess.id,
          chatTitle,
          isNew: false,
          lastPrompt: text,
          lastReply: replyText,
        });

        if (this.cancelled.has(sess.id)) {
          return this.respond(id, { stopReason: 'cancelled' });
        }

        this.notify('session/update', {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: replyText },
          },
        });
        return this.respond(id, { stopReason: 'end_turn' });
      } catch (err) {
        this.notify('session/update', {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `Error talking to Gemini Desktop: ${err.message}` },
          },
        });
        return this.respond(id, { stopReason: 'end_turn' });
      }
    }

    if (id !== undefined) {
      return this.respondError(id, -32601, `Method not found: ${method}`);
    }
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const flags = argv[0] === 'acp' ? argv.slice(1) : argv;

  if (flags.includes('--version') || flags.includes('-v')) {
    console.log(`gemini-desktop-ctl-acp ${VERSION}`);
    process.exit(0);
  }
  if (flags.includes('--check')) {
    try {
      const raw = await defaultRunGdc(['status', '--json'], 20000);
      const data = JSON.parse(raw);
      console.log(JSON.stringify({ ok: Boolean(data.ok), activeChat: data.activeChat?.title || null }));
      process.exit(0);
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
  }

  const server = new GeminiDesktopAcpServer();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      server.handleRequest(msg).catch((err) => {
        if (msg.id !== undefined) server.respondError(msg.id, -32603, err.message);
      });
    } catch {}
  });
}

if (process.argv[1] && import.meta.url === `file://${fs.realpathSync(process.argv[1])}`) {
  main();
}
