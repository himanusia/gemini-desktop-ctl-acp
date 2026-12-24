import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  GeminiDesktopAcpServer,
  extractPromptText,
  normalizeModelId,
} from '../bin/gemini-desktop-ctl-acp.mjs';

test('extractPromptText handles text and resource links', () => {
  const out = extractPromptText([
    { type: 'text', text: 'Halo' },
    { type: 'resource_link', uri: 'file:///tmp/demo.txt' },
  ]);
  assert.equal(out, 'Halo\n[File: file:///tmp/demo.txt]');
});

test('normalizeModelId maps Gemini Desktop models and Gemini CLI aliases', () => {
  assert.equal(normalizeModelId('Helium'), 'helium');
  assert.equal(normalizeModelId('Neon'), 'neon');
  assert.equal(normalizeModelId('Carbon'), 'carbon');
  assert.equal(normalizeModelId('gemini-2.5-flash'), 'helium');
  assert.equal(normalizeModelId('gemini-2.5-pro'), 'neon');
  assert.equal(normalizeModelId('auto'), 'neon');
});

test('ACP server syncs models, handles set_model/set_config_option, and persists across restarts', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdc-acp-test-'));
  const sessionsFile = path.join(tmpDir, 'acp-sessions.json');
  const sent1 = [];
  const calls1 = [];

  const mockGdc1 = async (args) => {
    calls1.push(args);
    if (args[0] === 'status') {
      return JSON.stringify({ currentModel: 'Carbon', activeChat: { title: 'Active' } });
    }
    if (args[0] === 'set-model') {
      return JSON.stringify({ ok: true, currentModel: args[1] });
    }
    if (args[0] === 'send') {
      return JSON.stringify({
        status: 'completed',
        windowTitle: 'Gemini — Uji Resume',
        reply: 'Halo balik dari Gemini Desktop!',
      });
    }
    return JSON.stringify({});
  };

  const server1 = new GeminiDesktopAcpServer({
    runGdc: mockGdc1,
    send: (obj) => sent1.push(obj),
    sessionsFile,
  });

  await server1.handleRequest({ id: 1, method: 'initialize', params: { protocolVersion: 1 } });
  assert.equal(sent1[0].result.agentCapabilities.loadSession, true);

  await server1.handleRequest({ id: 2, method: 'session/new', params: { cwd: '/tmp' } });
  const newRes = sent1[1].result;
  const sessionId = newRes.sessionId;
  assert.equal(newRes.models.currentModelId, 'carbon');
  assert.deepEqual(
    newRes.models.availableModels.map((m) => m.modelId),
    ['helium', 'neon', 'carbon']
  );
  assert.equal(newRes.configOptions[0].id, 'model');
  assert.equal(newRes.configOptions[0].currentValue, 'carbon');

  await server1.handleRequest({
    id: 3,
    method: 'session/set_model',
    params: { sessionId, modelId: 'helium' },
  });
  assert.ok(calls1.some((c) => c[0] === 'set-model' && c[1] === 'helium'));

  await server1.handleRequest({
    id: 4,
    method: 'session/set_config_option',
    params: { sessionId, configId: 'model', value: 'neon' },
  });
  assert.ok(calls1.some((c) => c[0] === 'set-model' && c[1] === 'neon'));

  await server1.handleRequest({
    id: 5,
    method: 'session/prompt',
    params: { sessionId, prompt: [{ type: 'text', text: 'Tes resume' }] },
  });
  const sendCall = calls1.find((c) => c[0] === 'send');
  assert.ok(sendCall.includes('--model') && sendCall.includes('neon'));

  // A follow-up names its chat in the same command, so nothing can switch chats in between.
  await server1.handleRequest({
    id: 6,
    method: 'session/prompt',
    params: { sessionId, prompt: [{ type: 'text', text: 'Lanjut' }] },
  });
  const followUp = calls1.filter((c) => c[0] === 'send').at(-1);
  assert.equal(followUp[followUp.indexOf('--to') + 1], 'Uji Resume');
  assert.ok(!calls1.some((c) => c[0] === 'switch-chat'));

  // Simulate full restart: brand new server instance reading same sessionsFile
  const sent2 = [];
  const calls2 = [];
  const server2 = new GeminiDesktopAcpServer({
    runGdc: async (args) => {
      calls2.push(args);
      if (args[0] === 'switch-chat') return JSON.stringify({ ok: true });
      if (args[0] === 'read-reply') return JSON.stringify({ reply: { text: 'Halo balik dari Gemini Desktop!' } });
      return JSON.stringify({ chats: [] });
    },
    send: (obj) => sent2.push(obj),
    sessionsFile,
  });

  await server2.handleRequest({ id: 10, method: 'session/load', params: { sessionId, cwd: '/tmp' } });
  assert.ok(calls2.some((c) => c[0] === 'switch-chat' && c[1] === 'Uji Resume'));
  const loadRes = sent2.find((m) => m.id === 10).result;
  assert.equal(loadRes.models.currentModelId, 'neon');
  assert.equal(loadRes.configOptions[0].currentValue, 'neon');

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('ACP binary prints version cleanly', () => {
  const bin = path.resolve(import.meta.dirname, '../bin/gemini-desktop-ctl-acp.mjs');
  const out = execFileSync(process.execPath, [bin, '--version'], { encoding: 'utf8' });
  assert.match(out, /gemini-desktop-ctl-acp 0\.3\.0/);
});
