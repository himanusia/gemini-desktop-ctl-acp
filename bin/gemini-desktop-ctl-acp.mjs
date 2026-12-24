#!/usr/bin/env node
/**
 * gemini-desktop-ctl-acp — Standalone ACP (Agent Client Protocol) JSON-RPC 2.0 stdio plugin
 * for gemini-desktop-ctl with persistent session resume and live Gemini Desktop model sync.
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { SessionStore } from '../src/session-store.mjs';

const VERSION = '0.3.0';
const DEFAULT_GDC_BIN = process.env.GEMINI_CTL_BIN || path.join(os.homedir(), '.local', 'bin', 'gemini-desktop-ctl');

export const DEFAULT_MODELS = [
  { modelId: 'helium', name: 'Helium', description: 'Fast everyday Gemini Desktop model' },
  { modelId: 'neon', name: 'Neon', description: 'Balanced Gemini Desktop model (default)' },
  { modelId: 'carbon', name: 'Carbon', description: 'Deepest reasoning Gemini Desktop model' },
];

export const DEFAULT_MODES = [
  { id: 'task', name: 'Task', description: 'Gemini Desktop Task mode' },
  { id: 'chat', name: 'Chat', description: 'Gemini Desktop Chat mode' },
];

export function normalizeModelId(raw, fallback = 'neon') {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return fallback;
  if (s === 'helium' || s.includes('helium') || s.includes('flash') || s.includes('fast')) return 'helium';
  if (s === 'carbon' || s.includes('carbon') || s.includes('ultra') || s.includes('thinking') || s.includes('deep')) return 'carbon';
  if (s === 'neon' || s.includes('neon') || s.includes('pro') || s === 'auto' || s === 'default') return 'neon';
  return fallback;
}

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

function buildConfigOptions(currentModeId, currentModelId) {
  return [
    {
      id: 'model',
      name: 'Model',
      description: 'Gemini Desktop model',
      category: 'model',
      type: 'select',
      currentValue: currentModelId,
      options: DEFAULT_MODELS.map((m) => ({
        value: m.modelId,
        name: m.name,
        description: m.description,
      })),
    },
    {
      id: 'mode',
      name: 'Mode',
      description: 'Gemini Desktop chat mode',
      category: 'mode',
      type: 'select',
      currentValue: currentModeId,
      options: DEFAULT_MODES.map((m) => ({
        value: m.id,
        name: m.name,
        description: m.description,
      })),
    },
  ];
}

export class GeminiDesktopAcpServer {
  constructor({
    runGdc = defaultRunGdc,
    send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n'),
    sessionsFile,
    defaultModel = null,
  } = {}) {
    this.runGdc = runGdc;
    this.send = send;
    this.store = new SessionStore(sessionsFile);
    this.defaultModel = defaultModel ? normalizeModelId(defaultModel) : null;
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

  async detectLiveModel(fallback = 'neon') {
    if (this.defaultModel) return this.defaultModel;
    try {
      const raw = await this.runGdc(['status', '--json'], 8000);
      const parsed = JSON.parse(raw);
      if (parsed?.currentModel) {
        return normalizeModelId(parsed.currentModel, fallback);
      }
    } catch {}
    return fallback;
  }

  sessionMetadata(sess) {
    const currentModeId = sess.mode === 'chat' ? 'chat' : 'task';
    const currentModelId = normalizeModelId(sess.model, 'neon');
    return {
      modes: {
        currentModeId,
        availableModes: DEFAULT_MODES,
      },
      models: {
        currentModelId,
        availableModels: DEFAULT_MODELS,
      },
      configOptions: buildConfigOptions(currentModeId, currentModelId),
    };
  }

  async applyModelChange(sess, rawModelId) {
    const nextModel = normalizeModelId(rawModelId, sess.model || 'neon');
    const updated = this.store.upsert({ id: sess.id, model: nextModel });
    try {
      await this.runGdc(['set-model', nextModel, '--json'], 25000);
    } catch {}
    const meta = this.sessionMetadata(updated);
    this.notify('session/update', {
      sessionId: updated.id,
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: meta.configOptions,
      },
    });
    return meta;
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
      const detectedModel = params.model
        ? normalizeModelId(params.model)
        : await this.detectLiveModel('neon');
      const sess = this.store.upsert({
        id: sessionId,
        chatTitle: null,
        cwd: params.cwd || process.cwd(),
        mode: 'task',
        model: detectedModel,
        isNew: true,
        lastPrompt: null,
        lastReply: null,
      });
      return this.respond(id, {
        sessionId,
        ...this.sessionMetadata(sess),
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
        const detectedModel = await this.detectLiveModel('neon');
        sess = this.store.findByChatTitle(titleCandidate) || this.store.upsert({
          id: reqId,
          chatTitle: titleCandidate,
          cwd: params.cwd || process.cwd(),
          mode: 'task',
          model: detectedModel,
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
            sess = this.store.upsert({ id: sess.id, lastReply: replayReply });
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
        ...this.sessionMetadata(sess),
      });
    }

    if (method === 'session/set_mode') {
      const sess = this.store.get(params.sessionId);
      if (sess && params.modeId) {
        const updated = this.store.upsert({ id: sess.id, mode: params.modeId === 'chat' ? 'chat' : 'task' });
        const meta = this.sessionMetadata(updated);
        this.notify('session/update', {
          sessionId: updated.id,
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: meta.configOptions,
          },
        });
      }
      return this.respond(id, {});
    }

    if (method === 'session/set_model') {
      const sess = this.store.get(params.sessionId);
      if (!sess) {
        return this.respondError(id, -32602, `Unknown sessionId: ${params.sessionId}`);
      }
      await this.applyModelChange(sess, params.modelId || params.model);
      return this.respond(id, {});
    }

    if (method === 'session/set_config_option') {
      const sess = this.store.get(params.sessionId);
      if (!sess) {
        return this.respondError(id, -32602, `Unknown sessionId: ${params.sessionId}`);
      }
      const configId = String(params.configId || '').trim();
      if (configId === 'model') {
        const meta = await this.applyModelChange(sess, params.value);
        return this.respond(id, { configOptions: meta.configOptions });
      }
      if (configId === 'mode') {
        const updated = this.store.upsert({ id: sess.id, mode: params.value === 'chat' ? 'chat' : 'task' });
        const meta = this.sessionMetadata(updated);
        this.notify('session/update', {
          sessionId: updated.id,
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: meta.configOptions,
          },
        });
        return this.respond(id, { configOptions: meta.configOptions });
      }
      return this.respond(id, { configOptions: this.sessionMetadata(sess).configOptions });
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
        const activeModel = sess.model ? normalizeModelId(sess.model) : null;

        if (sess.isNew) {
          const sendArgs = ['send', '--new-chat', '--wait', '--timeout', '180000', '--json'];
          if (sess.mode === 'chat') sendArgs.splice(2, 0, '--chat');
          if (activeModel) sendArgs.splice(2, 0, '--model', activeModel);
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
          const sendArgs = ['send', ...(chatTitle ? ['--to', chatTitle] : []), '--wait', '--timeout', '180000', '--json'];
          if (activeModel) sendArgs.splice(1, 0, '--model', activeModel);
          sendArgs.push(text);
          const raw = await this.runGdc(sendArgs, 270000);
          const data = JSON.parse(raw);
          if (data.chatTitle) {
            chatTitle = data.chatTitle; // Gemini may have renamed it
          } else if (data.windowTitle && !chatTitle) {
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

function parseCliModel(flags) {
  for (let i = 0; i < flags.length; i += 1) {
    if ((flags[i] === '--model' || flags[i] === '-m') && flags[i + 1]) {
      return flags[i + 1];
    }
    if (flags[i].startsWith('--model=')) {
      return flags[i].slice('--model='.length);
    }
  }
  return null;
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
      console.log(JSON.stringify({
        ok: true,
        activeChat: data.activeChat?.title || data.window?.title || null,
        currentModel: data.currentModel || null,
      }));
      process.exit(0);
    } catch (err) {
      console.error(JSON.stringify({ ok: false, error: err.message }));
      process.exit(1);
    }
  }

  const server = new GeminiDesktopAcpServer({ defaultModel: parseCliModel(flags) });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      await server.handleRequest(msg);
    } catch (err) {
      server.respondError(null, -32700, `Parse error: ${err.message}`);
    }
  });
}

const isEntrypoint = process.argv[1]
  ? import.meta.url === `file://${fs.realpathSync(process.argv[1])}`
  : false;

if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(`ACP fatal: ${err.message}\n`);
    process.exit(1);
  });
}
