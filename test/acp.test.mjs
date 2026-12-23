import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { GeminiDesktopAcpServer, extractPromptText } from '../bin/gemini-desktop-ctl-acp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(__dirname, '../bin/gemini-desktop-ctl-acp.mjs');

test('extractPromptText handles text and resource links', () => {
  assert.equal(
    extractPromptText([
      { type: 'text', text: 'Inspect this' },
      { type: 'resource_link', uri: 'file:///tmp/demo.js' },
    ]),
    'Inspect this\n[File: file:///tmp/demo.js]'
  );
});

test('ACP server persists sessions across restarts and replays history on session/load', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gdc-acp-test-'));
  const sessionsFile = path.join(tmpDir, 'acp-sessions.json');

  try {
    // 1. First server process: create session & prompt
    const sent1 = [];
    const server1 = new GeminiDesktopAcpServer({
      sessionsFile,
      send: (o) => sent1.push(o),
      runGdc: async (args) => {
        if (args[0] === 'send') {
          return JSON.stringify({
            ok: true,
            status: 'completed',
            windowTitle: 'Gemini — Project Alpha',
            reply: 'First answer from Gemini Desktop',
          });
        }
        return JSON.stringify({ ok: true });
      },
    });

    await server1.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
    await server1.handleRequest({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: '/tmp/alpha' } });
    const sessionId = sent1.find((m) => m.id === 2).result.sessionId;

    await server1.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'Start Project Alpha' }] },
    });

    // 2. Simulate full process restart with brand-new server instance reading same sessionsFile
    const sent2 = [];
    const calls2 = [];
    const server2 = new GeminiDesktopAcpServer({
      sessionsFile,
      send: (o) => sent2.push(o),
      runGdc: async (args) => {
        calls2.push(args);
        if (args[0] === 'list-chats') {
          return JSON.stringify({ ok: true, chats: [{ title: 'Project Alpha' }, { title: 'Other Desktop Chat' }] });
        }
        if (args[0] === 'switch-chat') {
          return JSON.stringify({ ok: true, switchedTo: args[1] });
        }
        if (args[0] === 'read-reply') {
          return JSON.stringify({ ok: true, reply: { text: 'First answer from Gemini Desktop' } });
        }
        if (args[0] === 'send') {
          return JSON.stringify({
            ok: true,
            status: 'completed',
            windowTitle: 'Gemini — Project Alpha',
            reply: 'Follow-up after resume!',
          });
        }
        return JSON.stringify({ ok: true });
      },
    });

    // session/list should include both persisted ACP session & unmapped live sidebar chat
    await server2.handleRequest({ jsonrpc: '2.0', id: 10, method: 'session/list', params: {} });
    const listResp = sent2.find((m) => m.id === 10).result.sessions;
    assert.equal(listResp.length, 2);
    assert.equal(listResp[0].sessionId, sessionId);
    assert.equal(listResp[1].sessionId, 'title:Other Desktop Chat');

    // session/load should switch-chat and replay last prompt + reply
    await server2.handleRequest({ jsonrpc: '2.0', id: 11, method: 'session/load', params: { sessionId } });
    assert.ok(calls2.some((c) => c[0] === 'switch-chat' && c[1] === 'Project Alpha'));
    const replayedAgent = sent2.find((m) => m.method === 'session/update' && m.params.update.sessionUpdate === 'agent_message_chunk');
    assert.equal(replayedAgent.params.update.content.text, 'First answer from Gemini Desktop');

    // Follow-up prompt on resumed session should NOT pass --new-chat
    await server2.handleRequest({
      jsonrpc: '2.0',
      id: 12,
      method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'Continue' }] },
    });
    const sendCall = calls2.find((c) => c[0] === 'send');
    assert.ok(!sendCall.includes('--new-chat'));
    assert.equal(sent2.find((m) => m.id === 12).result.stopReason, 'end_turn');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ACP binary prints version cleanly', () => {
  const v = execFileSync(process.execPath, [BIN, '--version'], { encoding: 'utf8' }).trim();
  assert.match(v, /^gemini-desktop-ctl-acp 0\./);
});
