import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectStopHookConflicts } from './hook_conflict.mjs';

export const DEFAULT_PROGRESS_DIR = '.agents/persistent/progress';

export const DEFAULT_STATE = {
  enabled: false,
  max_retries: 5,
  progress_dir: DEFAULT_PROGRESS_DIR,
  progress_file: '',
  verify_cmd: '',
  conversation_id: '',
  started_at: '',
};

/**
 * 将工作区 URI (file:///...) 或本地目录路径解析为合法存在的目录绝对路径。
 * @param {string} raw
 * @returns {string | null}
 */
export function resolveWorkspaceDir(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  let fsPath = trimmed;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      fsPath = fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  const resolved = path.resolve(fsPath);
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      return null;
    }
    return resolved;
  } catch {
    return null;
  }
}

export function getStatePath(workspaceRoot) {
  return path.join(workspaceRoot, '.agents', 'persistent', 'state.json');
}

export function readStateSafe(statePath) {
  if (!fs.existsSync(statePath)) {
    return {
      exists: false,
      corrupted: false,
      state: { ...DEFAULT_STATE },
      error: null,
    };
  }
  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        exists: true,
        corrupted: true,
        state: { ...DEFAULT_STATE },
        error: 'state.json 根节点必须是 JSON 对象',
      };
    }
    return {
      exists: true,
      corrupted: false,
      state: parsed,
      error: null,
    };
  } catch (err) {
    return {
      exists: true,
      corrupted: true,
      state: { ...DEFAULT_STATE },
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function writeState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

export function resolveSafeSubpath(workspaceRoot, relOrAbs, label = '路径') {
  if (typeof relOrAbs !== 'string' || !relOrAbs.trim()) {
    return { safe: true, skipped: true, targetPath: null };
  }
  const trimmed = relOrAbs.trim();
  const resolved = path.resolve(workspaceRoot, trimmed);
  const rel = path.relative(workspaceRoot, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return {
      safe: false,
      skipped: false,
      targetPath: null,
      error: `${label}必须位于当前工作区目录内`,
    };
  }
  return { safe: true, skipped: false, targetPath: resolved };
}

function parseFrontmatter(markdown) {
  const normalized = markdown.replace(/^\uFEFF/, '');
  const match = normalized.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return { meta: {}, body: normalized };
  }
  const meta = {};
  const lines = match[1].split(/\r?\n/);
  for (const line of lines) {
    const m = line.match(/^\s*([A-Za-z0-9_-]+)\s*:\s*(.*)\s*$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    meta[key] = val;
  }
  return { meta, body: normalized.slice(match[0].length) };
}

function extractQuestionFromBody(body) {
  const quoteRe = /^[ \t]*>[ \t]*(?:\*\*)?(?:用户提问|作者提问|提问|问题|Question|Prompt)(?:\*\*)?[ \t]*[:：][ \t]*(.+)$/im;
  const qMatch = body.match(quoteRe);
  if (qMatch && qMatch[1]) {
    return qMatch[1].trim();
  }
  const headingRe = /^[ \t]*#{1,3}[ \t]+(.+)$/m;
  const hMatch = body.match(headingRe);
  if (hMatch && hMatch[1]) {
    return hMatch[1].trim();
  }
  return '';
}

function extractTitleFromBody(body) {
  const hMatch = body.match(/^[ \t]*#[ \t]+(.+)$/m);
  return hMatch && hMatch[1] ? hMatch[1].trim() : '';
}

export function parseProgressMarkdown(markdown) {
  const { meta, body } = parseFrontmatter(markdown);
  const cleaned = body.replace(/```[\s\S]*?```/g, '');
  const regex = /^[ \t]*[-*][ \t]+\[([ xX])\][ \t]*(.*)$/gm;
  const items = [];
  let match;
  while ((match = regex.exec(cleaned)) !== null) {
    const done = match[1].toLowerCase() === 'x';
    const text = (match[2] || '').trim() || '(未命名任务)';
    items.push({ done, text });
  }
  const doneCount = items.filter((i) => i.done).length;
  const title = extractTitleFromBody(body);
  const question =
    meta.question ||
    meta.prompt ||
    meta.user_question ||
    extractQuestionFromBody(body) ||
    title ||
    '';

  return {
    conversationId: meta.conversation_id || meta.session_id || '',
    createdAt: meta.created_at || '',
    title,
    question,
    total: items.length,
    done: doneCount,
    remaining: items.length - doneCount,
    items: items.slice(0, 100),
  };
}

function formatLocalTime(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function readChecklistFile(workspaceRoot, filePath, isLegacy = false) {
  const stat = fs.statSync(filePath);
  const content = fs.readFileSync(filePath, 'utf8');
  const parsed = parseProgressMarkdown(content);
  const fileName = path.basename(filePath);
  const relPath = path.relative(workspaceRoot, filePath).replace(/\\/g, '/');
  const fallbackName = fileName.replace(/\.md$/i, '');

  return {
    id: relPath,
    fileName,
    relPath,
    isLegacy,
    conversationId: parsed.conversationId,
    createdAt: parsed.createdAt,
    updatedAtMs: stat.mtimeMs,
    updatedAtLabel: formatLocalTime(stat.mtimeMs),
    title: parsed.title || fallbackName,
    question: parsed.question || fallbackName,
    total: parsed.total,
    done: parsed.done,
    remaining: parsed.remaining,
    items: parsed.items,
  };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function matchesConversation(checklist, conversationId) {
  const target = typeof conversationId === 'string' ? conversationId.trim().toLowerCase() : '';
  if (!target) {
    return false;
  }

  const fm = typeof checklist?.conversationId === 'string' ? checklist.conversationId.trim().toLowerCase() : '';
  if (fm) {
    if (fm === target) {
      return true;
    }
    if (fm.length >= 8 && target.startsWith(fm)) {
      return true;
    }
    if (target.length >= 8 && fm.startsWith(target)) {
      return true;
    }
    return false;
  }

  if (checklist?.isLegacy) {
    return false;
  }

  const fname = typeof checklist?.fileName === 'string' ? checklist.fileName.toLowerCase() : '';
  if (!fname) {
    return false;
  }
  if (fname.includes(target)) {
    return true;
  }
  if (target.length >= 8) {
    const short8 = target.slice(0, 8);
    const tokenRe = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(short8)}(?:[^a-z0-9]|$)`, 'i');
    return tokenRe.test(fname);
  }
  return false;
}

export function readAllProgressChecklists(workspaceRoot, progressDir, legacyProgressFile, options) {
  const effectiveDir =
    typeof progressDir === 'string' && progressDir.trim() ? progressDir.trim() : DEFAULT_PROGRESS_DIR;
  const opts = options && typeof options === 'object' ? options : null;
  const scope =
    opts && opts.scope === 'all'
      ? 'all'
      : opts && (opts.scope === 'conversation' || Object.prototype.hasOwnProperty.call(opts, 'conversationId'))
        ? 'conversation'
        : 'all';
  const targetConvId = opts && typeof opts.conversationId === 'string' ? opts.conversationId.trim() : '';

  const dirCheck = resolveSafeSubpath(workspaceRoot, effectiveDir, 'progress_dir');
  if (!dirCheck.safe) {
    return {
      progressDir: effectiveDir,
      dirExists: false,
      error: dirCheck.error,
      scope,
      conversationId: targetConvId,
      count: 0,
      totalWorkspaceCount: 0,
      checklists: [],
    };
  }

  const allChecklists = [];
  const seenPaths = new Set();

  if (dirCheck.targetPath && fs.existsSync(dirCheck.targetPath)) {
    try {
      const entries = fs.readdirSync(dirCheck.targetPath, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !/\.md$/i.test(entry.name)) {
          continue;
        }
        const fullPath = path.join(dirCheck.targetPath, entry.name);
        try {
          allChecklists.push(readChecklistFile(workspaceRoot, fullPath, false));
          seenPaths.add(path.resolve(fullPath).toLowerCase());
        } catch {
          // 跳过不可读的单个文件
        }
      }
    } catch (err) {
      return {
        progressDir: effectiveDir,
        dirExists: true,
        error: err instanceof Error ? err.message : String(err),
        scope,
        conversationId: targetConvId,
        count: 0,
        totalWorkspaceCount: 0,
        checklists: [],
      };
    }
  }

  // 向下兼容：若工作区根目录仍存在旧版 PROGRESS.md（或用户配置的 progress_file）
  // 仅在 scope === 'all' 或其 frontmatter 明确归属当前对话时纳入展示
  const legacyCandidates = [];
  if (typeof legacyProgressFile === 'string' && legacyProgressFile.trim()) {
    legacyCandidates.push(legacyProgressFile.trim());
  } else {
    legacyCandidates.push('PROGRESS.md');
  }

  for (const candidate of legacyCandidates) {
    const fileCheck = resolveSafeSubpath(workspaceRoot, candidate, 'progress_file');
    if (fileCheck.safe && fileCheck.targetPath && fs.existsSync(fileCheck.targetPath)) {
      const norm = path.resolve(fileCheck.targetPath).toLowerCase();
      if (!seenPaths.has(norm)) {
        try {
          if (fs.statSync(fileCheck.targetPath).isFile()) {
            allChecklists.push(readChecklistFile(workspaceRoot, fileCheck.targetPath, true));
            seenPaths.add(norm);
          }
        } catch {}
      }
    }
  }

  const filtered =
    scope === 'conversation'
      ? allChecklists.filter((item) => matchesConversation(item, targetConvId))
      : allChecklists;

  // 按最新修改时间降序，确保最新那份排在首位（默认展开）
  filtered.sort((a, b) => {
    if (b.updatedAtMs !== a.updatedAtMs) {
      return b.updatedAtMs - a.updatedAtMs;
    }
    const createdCmp = String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
    if (createdCmp !== 0) {
      return createdCmp;
    }
    return b.fileName.localeCompare(a.fileName);
  });

  return {
    progressDir: effectiveDir,
    dirExists: Boolean(dirCheck.targetPath && fs.existsSync(dirCheck.targetPath)),
    error: null,
    scope,
    conversationId: targetConvId,
    count: filtered.length,
    totalWorkspaceCount: allChecklists.length,
    checklists: filtered,
  };
}

function normalizeSnapshotOptions(options) {
  if (typeof options === 'string') {
    return { conversationId: options.trim(), scope: 'conversation' };
  }
  const opts = options && typeof options === 'object' ? options : {};
  const scope = opts.scope === 'all' ? 'all' : 'conversation';
  const conversationId = typeof opts.conversationId === 'string' ? opts.conversationId.trim() : '';
  return { conversationId, scope };
}

export function getWorkspaceSnapshot(rawWorkspace, options = {}) {
  const workspaceRoot = resolveWorkspaceDir(rawWorkspace);
  if (!workspaceRoot) {
    return {
      ok: false,
      error: '未检测到有效的工作区目录',
    };
  }
  const { conversationId, scope } = normalizeSnapshotOptions(options);
  const statePath = getStatePath(workspaceRoot);
  const info = readStateSafe(statePath);
  const effectiveProgressDir =
    typeof info.state.progress_dir === 'string' && info.state.progress_dir.trim()
      ? info.state.progress_dir.trim()
      : DEFAULT_PROGRESS_DIR;

  const effectiveState = {
    enabled: info.state.enabled === true,
    max_retries:
      typeof info.state.max_retries === 'number' && Number.isFinite(info.state.max_retries) && info.state.max_retries >= 1
        ? Math.floor(info.state.max_retries)
        : DEFAULT_STATE.max_retries,
    progress_dir: effectiveProgressDir,
    progress_file: typeof info.state.progress_file === 'string' ? info.state.progress_file.trim() : '',
    verify_cmd: typeof info.state.verify_cmd === 'string' ? info.state.verify_cmd : DEFAULT_STATE.verify_cmd,
    conversation_id:
      typeof info.state.conversation_id === 'string'
        ? info.state.conversation_id.trim()
        : typeof info.state.session_id === 'string'
          ? info.state.session_id.trim()
          : '',
    started_at: typeof info.state.started_at === 'string' ? info.state.started_at.trim() : '',
  };

  const progressCollection = readAllProgressChecklists(
    workspaceRoot,
    effectiveState.progress_dir,
    effectiveState.progress_file,
    { conversationId, scope }
  );

  return {
    ok: true,
    workspaceRoot,
    workspaceName: path.basename(workspaceRoot) || workspaceRoot,
    currentConversationId: conversationId,
    statePath,
    exists: info.exists,
    corrupted: info.corrupted,
    error: info.error,
    state: effectiveState,
    progressCollection,
  };
}

export function toggleWorkspaceState(rawWorkspace, conversationId = '', options = {}) {
  const workspaceRoot = resolveWorkspaceDir(rawWorkspace);
  if (!workspaceRoot) {
    return { ok: false, error: '未检测到有效的工作区目录' };
  }
  const statePath = getStatePath(workspaceRoot);
  const info = readStateSafe(statePath);
  if (info.corrupted) {
    return {
      ok: false,
      corrupted: true,
      error: `state.json JSON 损坏（${info.error}），请先点击“重置为默认配置”或手动修复。`,
    };
  }
  const nextEnabled = info.exists ? !(info.state.enabled === true) : true;
  const boundId = typeof conversationId === 'string' ? conversationId.trim() : '';
  const progressDir =
    typeof info.state.progress_dir === 'string' && info.state.progress_dir.trim()
      ? info.state.progress_dir.trim()
      : DEFAULT_PROGRESS_DIR;

  if (nextEnabled) {
    const dirCheck = resolveSafeSubpath(workspaceRoot, progressDir, 'progress_dir');
    if (dirCheck.safe && dirCheck.targetPath) {
      fs.mkdirSync(dirCheck.targetPath, { recursive: true });
    }
  }

  const nextState = info.exists
    ? {
        ...info.state,
        progress_dir: progressDir,
        enabled: nextEnabled,
        conversation_id: nextEnabled ? boundId : '',
        started_at: nextEnabled ? new Date().toISOString() : '',
      }
    : {
        ...DEFAULT_STATE,
        progress_dir: progressDir,
        enabled: true,
        conversation_id: boundId,
        started_at: new Date().toISOString(),
      };
  if (!nextEnabled && 'session_id' in nextState) {
    nextState.session_id = '';
  }
  writeState(statePath, nextState);
  const snapshot = getWorkspaceSnapshot(workspaceRoot, {
    conversationId: boundId,
    scope: options?.scope,
  });

  // 仅在切换到 ON 的那一刻执行轻量只读冲突检测，绝不阻断开启
  let conflicts = { hasConflict: false, warnings: [] };
  if (nextEnabled) {
    try {
      conflicts = detectStopHookConflicts({
        workspaceDir: workspaceRoot,
        ...(options?.conflictCheckOptions || {}),
      });
    } catch {
      conflicts = { hasConflict: false, warnings: [] };
    }
  }

  return {
    ...snapshot,
    conflicts,
  };
}

export function configureWorkspaceState(rawWorkspace, updates = {}, options = {}) {
  const workspaceRoot = resolveWorkspaceDir(rawWorkspace);
  if (!workspaceRoot) {
    return { ok: false, error: '未检测到有效的工作区目录' };
  }
  const statePath = getStatePath(workspaceRoot);
  const info = readStateSafe(statePath);
  if (info.corrupted) {
    return {
      ok: false,
      corrupted: true,
      error: `state.json JSON 损坏（${info.error}），请先重置或修复后再保存配置。`,
    };
  }

  const maxRetriesRaw = updates.max_retries;
  const maxRetries = Number.parseInt(String(maxRetriesRaw), 10);
  if (!/^\d+$/.test(String(maxRetriesRaw).trim()) || !Number.isInteger(maxRetries) || maxRetries < 1) {
    return { ok: false, error: 'max_retries 必须是大于等于 1 的正整数' };
  }

  const progressDir =
    typeof updates.progress_dir === 'string' && updates.progress_dir.trim()
      ? updates.progress_dir.trim()
      : DEFAULT_PROGRESS_DIR;
  const dirCheck = resolveSafeSubpath(workspaceRoot, progressDir, 'progress_dir');
  if (!dirCheck.safe) {
    return { ok: false, error: dirCheck.error };
  }

  const verifyCmd = typeof updates.verify_cmd === 'string' ? updates.verify_cmd.trim() : '';

  if (dirCheck.targetPath) {
    fs.mkdirSync(dirCheck.targetPath, { recursive: true });
  }

  const baseState = info.exists ? { ...DEFAULT_STATE, ...info.state } : { ...DEFAULT_STATE };
  const nextState = {
    ...baseState,
    max_retries: maxRetries,
    progress_dir: progressDir,
    verify_cmd: verifyCmd,
  };
  writeState(statePath, nextState);
  return getWorkspaceSnapshot(workspaceRoot, options);
}

export function resetCorruptedState(rawWorkspace, options = {}) {
  const workspaceRoot = resolveWorkspaceDir(rawWorkspace);
  if (!workspaceRoot) {
    return { ok: false, error: '未检测到有效的工作区目录' };
  }
  const statePath = getStatePath(workspaceRoot);
  writeState(statePath, { ...DEFAULT_STATE });
  return getWorkspaceSnapshot(workspaceRoot, options);
}
