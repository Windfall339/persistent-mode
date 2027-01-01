#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import {
  configureWorkspaceState,
  getWorkspaceSnapshot,
  resetCorruptedState,
  toggleWorkspaceState,
} from './lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.join(__dirname, 'index.html');

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store, max-age=0',
};

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    contentType: 'application/json; charset=utf-8',
    status,
    headers: NO_STORE_HEADERS,
  });
}

const app = new SidecarApp();

function resolveRequestConversationId(data) {
  if (data && Object.prototype.hasOwnProperty.call(data, 'conversationId')) {
    return typeof data.conversationId === 'string' ? data.conversationId.trim() : '';
  }
  return String(app.config?.conversationId || '').trim();
}

function resolveRequestScope(data) {
  return data && data.scope === 'all' ? 'all' : 'conversation';
}

app.page('/', () => {
  const html = fs.readFileSync(HTML_PATH, 'utf8');
  return new Response(html, {
    contentType: 'text/html; charset=utf-8',
    headers: NO_STORE_HEADERS,
  });
});

app.api('/api/health', () => jsonResponse({ ok: true }), 'GET');

app.api(
  '/api/state',
  (data) => {
    const snapshot = getWorkspaceSnapshot(data.workspace, {
      conversationId: resolveRequestConversationId(data),
      scope: resolveRequestScope(data),
    });
    return jsonResponse(snapshot, snapshot.ok ? 200 : 400);
  },
  'GET'
);

app.api(
  '/api/toggle',
  (data) => {
    const convId = resolveRequestConversationId(data);
    const result = toggleWorkspaceState(data.workspace, convId, {
      scope: resolveRequestScope(data),
    });
    return jsonResponse(result, result.ok ? 200 : 400);
  },
  'POST'
);

app.api(
  '/api/configure',
  (data) => {
    const result = configureWorkspaceState(
      data.workspace,
      {
        max_retries: data.max_retries,
        progress_dir: data.progress_dir,
        verify_cmd: data.verify_cmd,
      },
      {
        conversationId: resolveRequestConversationId(data),
        scope: resolveRequestScope(data),
      }
    );
    return jsonResponse(result, result.ok ? 200 : 400);
  },
  'POST'
);

app.api(
  '/api/reset',
  (data) => {
    const result = resetCorruptedState(data.workspace, {
      conversationId: resolveRequestConversationId(data),
      scope: resolveRequestScope(data),
    });
    return jsonResponse(result, result.ok ? 200 : 400);
  },
  'POST'
);

await app.run();
