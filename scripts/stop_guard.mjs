#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_PROGRESS_DIR = '.agents/persistent/progress';
const VERIFY_CMD_TIMEOUT_MS = 20_000;
const MAX_EXCERPT_CHARS = 500;
const TRANSCRIPT_HEAD_BYTES = 64 * 1024;
const TRANSCRIPT_TAIL_BYTES = 64 * 1024;
const TRANSCRIPT_HEAD_SAMPLE = 12;

const SUBAGENT_ROLE_RE = /\b(?:subagent|worker|child|swarm[_-]?worker)\b/i;
const SWARM_WORKER_RE = /<swarm_worker\b|You are a swarm worker\b/i;
const MESSAGE_SENDER_RE =
  /\[Message\]\s+timestamp=\S+(?:[ \t]+(?!content=|sender=)[\w-]+=\S+)*[ \t]+sender=([^\s\]]+)/i;

function emitAndExit(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
  process.exit(0);
}

function nonEmptyStr(val) {
  return typeof val === 'string' ? val.trim() : '';
}

function readStdinPayload() {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    return {};
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return {};
  }
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseExecutionNum(payload) {
  const raw = payload.executionNum ?? payload.execution_num;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === 'string' && raw.trim() !== '') {
    const num = Number(raw);
    if (Number.isFinite(num)) {
      return num;
    }
  }
  return 0;
}

function resolveConversationId(payload) {
  return (
    nonEmptyStr(payload.conversationId) ||
    nonEmptyStr(payload.conversation_id) ||
    nonEmptyStr(payload.sessionId) ||
    nonEmptyStr(payload.session_id)
  );
}

function extractMessageSender(text) {
  if (typeof text !== 'string' || !text) {
    return '';
  }
  const match = text.match(MESSAGE_SENDER_RE);
  return match && match[1] ? match[1].trim().toLowerCase() : '';
}

function isExplicitSubagentPayload(payload, env = process.env) {
  const e = env && typeof env === 'object' ? env : {};
  if (nonEmptyStr(e.ANTIGRAVITY_PARENT_CONVERSATION_ID)) {
    return true;
  }
  const envSub = nonEmptyStr(e.ANTIGRAVITY_SUBAGENT).toLowerCase();
  if (envSub === '1' || envSub === 'true') {
    return true;
  }
  const envSwarm = nonEmptyStr(e.ANTIGRAVITY_SWARM_WORKER).toLowerCase();
  if (envSwarm === '1' || envSwarm === 'true') {
    return true;
  }

  const meta =
    payload.metadata && typeof payload.metadata === 'object' && !Array.isArray(payload.metadata)
      ? payload.metadata
      : {};

  for (const obj of [payload, meta]) {
    if (
      obj.subagent === true ||
      obj.isSubagent === true ||
      obj.is_subagent === true ||
      obj.swarmWorker === true ||
      obj.swarm_worker === true
    ) {
      return true;
    }
    if (
      nonEmptyStr(obj.subagentId) ||
      nonEmptyStr(obj.subagent_id) ||
      nonEmptyStr(obj.parentConversationId) ||
      nonEmptyStr(obj.parent_conversation_id) ||
      nonEmptyStr(obj.parentSessionId) ||
      nonEmptyStr(obj.parent_session_id)
    ) {
      return true;
    }
    for (const roleVal of [
      obj.role,
      obj.agentRole,
      obj.agent_role,
      obj.agentType,
      obj.agent_type,
      obj.sessionType,
      obj.session_type,
    ]) {
      const r = nonEmptyStr(roleVal);
      if (r && SUBAGENT_ROLE_RE.test(r)) {
        return true;
      }
    }
  }

  const convId = resolveConversationId(payload);
  const rootId =
    nonEmptyStr(payload.rootConversationId) ||
    nonEmptyStr(payload.root_conversation_id) ||
    nonEmptyStr(meta.rootConversationId) ||
    nonEmptyStr(meta.root_conversation_id);
  if (rootId && convId && rootId !== convId) {
    return true;
  }

  const lastInput = nonEmptyStr(payload.lastUserInput) || nonEmptyStr(payload.last_user_input);
  if (lastInput) {
    const sender = extractMessageSender(lastInput);
    if (sender && sender !== 'system') {
      return true;
    }
  }

  return false;
}

function parseJsonLines(rawText, maxCount = Infinity) {
  const steps = [];
  const lines = rawText.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === 'object') {
        steps.push(obj);
        if (steps.length >= maxCount) {
          break;
        }
      }
    } catch {}
  }
  return steps;
}

function readBoundedSlice(filePath, offset, length) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, offset);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function isSubagentTranscript(transcriptPath) {
  const tp = nonEmptyStr(transcriptPath);
  if (!tp) {
    return false;
  }
  let fileSize = 0;
  try {
    const st = fs.statSync(tp);
    if (!st.isFile() || st.size === 0) {
      return false;
    }
    fileSize = st.size;
  } catch {
    return false;
  }

  let headText = '';
  try {
    headText = readBoundedSlice(tp, 0, Math.min(fileSize, TRANSCRIPT_HEAD_BYTES));
  } catch {
    return false;
  }

  const headSteps = parseJsonLines(headText, TRANSCRIPT_HEAD_SAMPLE);
  for (const step of headSteps) {
    if (step.type === 'SYSTEM_MESSAGE' && typeof step.content === 'string' && SWARM_WORKER_RE.test(step.content)) {
      return true;
    }
  }

  let hasUserInput = false;
  let hasParentDispatch = false;
  let nonSessionStartSystemCount = 0;

  for (const step of headSteps) {
    if (step.type === 'USER_INPUT') {
      hasUserInput = true;
      break;
    }
    if (step.type === 'SYSTEM_MESSAGE') {
      const content = typeof step.content === 'string' ? step.content : '';
      const sender = extractMessageSender(content);
      if (sender === 'system') {
        continue;
      }
      if (sender) {
        hasParentDispatch = true;
      }
      if (!content.includes('injected by a SessionStart hook')) {
        nonSessionStartSystemCount += 1;
      }
    }
  }

  if (hasUserInput) {
    if (fileSize > TRANSCRIPT_HEAD_BYTES) {
      try {
        const tailOffset = Math.max(0, fileSize - TRANSCRIPT_TAIL_BYTES);
        const tailText = readBoundedSlice(tp, tailOffset, fileSize - tailOffset);
        if (SWARM_WORKER_RE.test(tailText)) {
          const tailSteps = parseJsonLines(tailText);
          if (
            tailSteps.some(
              (s) => s.type === 'SYSTEM_MESSAGE' && typeof s.content === 'string' && SWARM_WORKER_RE.test(s.content)
            )
          ) {
            return true;
          }
        }
      } catch {}
    }
    return false;
  }

  if (hasParentDispatch) {
    return true;
  }
  if (headSteps.length >= 2 && headSteps[0]?.type === 'SYSTEM_MESSAGE' && nonSessionStartSystemCount >= 1) {
    return true;
  }

  return false;
}

function resolveWorkspaceRoot(payload) {
  if (process.env.PERSISTENT_ROOT) {
    return path.resolve(process.env.PERSISTENT_ROOT);
  }
  const candidates = [];
  if (typeof payload.cwd === 'string' && payload.cwd.trim()) {
    candidates.push(payload.cwd.trim());
  }
  if (Array.isArray(payload.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === 'string' && p.trim()) {
        candidates.push(p.trim());
      }
    }
  }
  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    if (fs.existsSync(path.join(resolved, '.agents', 'persistent', 'state.json'))) {
      return resolved;
    }
  }
  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    if (fs.existsSync(resolved)) {
      return resolved;
    }
  }
  return null;
}

function hasWorkspaceLocalStopGuard(workspaceRoot) {
  const localHooksPath = path.join(workspaceRoot, '.agents', 'hooks.json');
  if (!fs.existsSync(localHooksPath)) {
    return false;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(localHooksPath, 'utf8'));
    const guard = parsed && typeof parsed === 'object' ? parsed['persistent-stop-guard'] : null;
    if (!guard || typeof guard !== 'object') {
      return false;
    }
    if (guard.enabled === false) {
      return false;
    }
    return Array.isArray(guard.Stop) && guard.Stop.length > 0;
  } catch {
    return false;
  }
}

function readState(statePath) {
  if (!fs.existsSync(statePath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeStateQuietly(statePath, nextState) {
  try {
    fs.writeFileSync(statePath, JSON.stringify(nextState, null, 2) + '\n', 'utf8');
  } catch {}
}

function disableState(statePath, state) {
  const nextState = { ...state, enabled: false, conversation_id: '', started_at: '' };
  if ('session_id' in nextState) {
    nextState.session_id = '';
  }
  writeStateQuietly(statePath, nextState);
}

function claimConversationId(statePath, state, convId) {
  if (!convId) {
    return;
  }
  const bound = nonEmptyStr(state.conversation_id) || nonEmptyStr(state.session_id);
  if (bound) {
    return;
  }
  writeStateQuietly(statePath, { ...state, conversation_id: convId });
}

function extractFrontmatterConvId(filePath) {
  try {
    const head = readBoundedSlice(filePath, 0, 2048).replace(/^\uFEFF/, '');
    const m = head.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!m) return '';
    const lineMatch = m[1].match(/^\s*(?:conversation_id|session_id)\s*:\s*(.+?)\s*$/im);
    if (!lineMatch) return '';
    return lineMatch[1].replace(/^["']|["']$/g, '').trim();
  } catch {
    return '';
  }
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isSameConversationId(a, b) {
  const left = nonEmptyStr(a).toLowerCase();
  const right = nonEmptyStr(b).toLowerCase();
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.length >= 8 && right.startsWith(left)) return true;
  if (right.length >= 8 && left.startsWith(right)) return true;
  return false;
}

function fileMatchesConversation(file, convId) {
  const target = nonEmptyStr(convId).toLowerCase();
  if (!target) return false;
  if (file.fmConvId) {
    return isSameConversationId(file.fmConvId, target);
  }
  const lname = file.name.toLowerCase();
  if (lname.includes(target)) {
    return true;
  }
  if (target.length >= 8) {
    const short8 = target.slice(0, 8);
    const tokenRe = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(short8)}(?:[^a-z0-9]|$)`, 'i');
    return tokenRe.test(lname);
  }
  return false;
}

function hasUncheckedTasksInFile(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    return findUncheckedTasks(content).length > 0;
  } catch {
    return false;
  }
}

/**
 * 定位当前对话对应的独立进度清单文件（严格隔离其他对话清单，支持同对话多轮独立清单）。
 */
function resolveTargetProgressFile(workspaceRoot, state, convId) {
  const progressDir = nonEmptyStr(state.progress_dir) || DEFAULT_PROGRESS_DIR;
  const legacyFile = nonEmptyStr(state.progress_file);
  const dirPath = path.isAbsolute(progressDir) ? progressDir : path.resolve(workspaceRoot, progressDir);
  const startedMs = Date.parse(nonEmptyStr(state.started_at));

  if (fs.existsSync(dirPath)) {
    try {
      const mdFiles = fs
        .readdirSync(dirPath, { withFileTypes: true })
        .filter((e) => e.isFile() && /\.md$/i.test(e.name))
        .map((e) => {
          const full = path.join(dirPath, e.name);
          const stat = fs.statSync(full);
          return {
            name: e.name,
            full,
            mtimeMs: stat.mtimeMs,
            fmConvId: extractFrontmatterConvId(full),
          };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

      if (convId && mdFiles.length > 0) {
        const convFiles = mdFiles.filter((f) => fileMatchesConversation(f, convId));
        if (convFiles.length > 0) {
          if (Number.isFinite(startedMs)) {
            const recentForConv = convFiles.find((f) => f.mtimeMs >= startedMs - 2000);
            if (recentForConv) {
              return {
                found: true,
                filePath: recentForConv.full,
                displayPath: path.relative(workspaceRoot, recentForConv.full).replace(/\\/g, '/'),
                progressDir,
              };
            }
            const activeUnchecked = convFiles.find((f) => hasUncheckedTasksInFile(f.full));
            if (activeUnchecked) {
              return {
                found: true,
                filePath: activeUnchecked.full,
                displayPath: path.relative(workspaceRoot, activeUnchecked.full).replace(/\\/g, '/'),
                progressDir,
              };
            }
          } else {
            return {
              found: true,
              filePath: convFiles[0].full,
              displayPath: path.relative(workspaceRoot, convFiles[0].full).replace(/\\/g, '/'),
              progressDir,
            };
          }
        } else if (Number.isFinite(startedMs)) {
          // 仅允许回退到未标注其他 conversation_id 的新文件，避免误命中其他会话清单
          const recentUnscoped = mdFiles.find((f) => !f.fmConvId && f.mtimeMs >= startedMs - 2000);
          if (recentUnscoped) {
            return {
              found: true,
              filePath: recentUnscoped.full,
              displayPath: path.relative(workspaceRoot, recentUnscoped.full).replace(/\\/g, '/'),
              progressDir,
            };
          }
        }
      } else if (!convId && mdFiles.length > 0) {
        if (Number.isFinite(startedMs)) {
          const recent = mdFiles.find((f) => f.mtimeMs >= startedMs - 2000);
          if (recent) {
            return {
              found: true,
              filePath: recent.full,
              displayPath: path.relative(workspaceRoot, recent.full).replace(/\\/g, '/'),
              progressDir,
            };
          }
        } else {
          return {
            found: true,
            filePath: mdFiles[0].full,
            displayPath: path.relative(workspaceRoot, mdFiles[0].full).replace(/\\/g, '/'),
            progressDir,
          };
        }
      }
    } catch {}
  }

  // 向下兼容旧版单文件 progress_file（若其 frontmatter 标明了其他会话则跳过）
  if (legacyFile) {
    const legacyPath = path.isAbsolute(legacyFile) ? legacyFile : path.resolve(workspaceRoot, legacyFile);
    if (fs.existsSync(legacyPath)) {
      const legacyFm = extractFrontmatterConvId(legacyPath);
      if (!convId || !legacyFm || isSameConversationId(legacyFm, convId)) {
        return {
          found: true,
          filePath: legacyPath,
          displayPath: legacyFile,
          progressDir,
        };
      }
    }
  }

  return {
    found: false,
    filePath: null,
    displayPath: progressDir,
    progressDir,
  };
}

function stripFencedCodeBlocks(markdown) {
  return markdown.replace(/```[\s\S]*?```/g, '');
}

function findUncheckedTasks(markdown) {
  const cleaned = stripFencedCodeBlocks(markdown);
  const regex = /^[ \t]*[-*][ \t]+\[[ \t]\][ \t]*(.*)$/gm;
  const tasks = [];
  let match;
  while ((match = regex.exec(cleaned)) !== null) {
    const label = (match[1] || '').trim() || '(未命名任务)';
    tasks.push(label);
  }
  return tasks;
}

function summarizeOutput(stdout, stderr) {
  const combined = [stderr, stdout]
    .map((s) => (typeof s === 'string' ? s.trim() : ''))
    .filter(Boolean)
    .join(' | ')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!combined) {
    return '';
  }
  return combined.length <= MAX_EXCERPT_CHARS ? combined : combined.slice(0, MAX_EXCERPT_CHARS) + '...';
}

function runVerifyCommand(command, workspaceRoot) {
  const result = spawnSync(command, {
    shell: true,
    cwd: workspaceRoot,
    encoding: 'utf8',
    timeout: VERIFY_CMD_TIMEOUT_MS,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
  });

  if (result.error) {
    if (result.error.code === 'ETIMEDOUT') {
      return {
        ok: false,
        message: `验收命令执行超时（>${VERIFY_CMD_TIMEOUT_MS / 1000}s）：\`${command}\`，请排查卡死问题后重试。`,
      };
    }
    return {
      ok: false,
      message: `验收命令执行异常（${result.error.message}）：\`${command}\`。`,
    };
  }

  if (result.status !== 0) {
    const excerpt = summarizeOutput(result.stdout, result.stderr);
    const detail = excerpt ? `，报错摘要：${excerpt}` : '';
    return {
      ok: false,
      message: `验收命令退出码为 ${result.status}（\`${command}\`）${detail}。`,
    };
  }

  return { ok: true };
}

function main() {
  const payload = readStdinPayload();

  const hookEvent = nonEmptyStr(payload.hookEventName) || nonEmptyStr(payload.hook_event_name);
  if (hookEvent && hookEvent.toLowerCase() !== 'stop') {
    emitAndExit({});
  }

  if (payload.terminationReason === 'USER_CANCELED' || payload.termination_reason === 'USER_CANCELED') {
    emitAndExit({});
  }

  if (isExplicitSubagentPayload(payload, process.env)) {
    emitAndExit({});
  }

  const transcriptPath = nonEmptyStr(payload.transcriptPath) || nonEmptyStr(payload.transcript_path);
  if (isSubagentTranscript(transcriptPath)) {
    emitAndExit({});
  }

  const workspaceRoot = resolveWorkspaceRoot(payload);
  if (!workspaceRoot) {
    emitAndExit({});
  }

  if (hasWorkspaceLocalStopGuard(workspaceRoot)) {
    emitAndExit({});
  }

  const statePath = path.join(workspaceRoot, '.agents', 'persistent', 'state.json');
  const state = readState(statePath);
  if (!state || state.enabled !== true) {
    emitAndExit({});
  }

  const convId = resolveConversationId(payload);
  const boundConvId = nonEmptyStr(state.conversation_id) || nonEmptyStr(state.session_id);
  if (boundConvId && convId && boundConvId !== convId) {
    emitAndExit({});
  }

  if (payload.fullyIdle === false || payload.fully_idle === false) {
    claimConversationId(statePath, state, convId);
    emitAndExit({});
  }

  const executionNum = parseExecutionNum(payload);
  const maxRetries =
    typeof state.max_retries === 'number' && Number.isFinite(state.max_retries) && state.max_retries >= 1
      ? Math.floor(state.max_retries)
      : DEFAULT_MAX_RETRIES;

  if (executionNum >= maxRetries) {
    disableState(statePath, state);
    emitAndExit({});
  }

  const verifyCmd = typeof state.verify_cmd === 'string' ? state.verify_cmd.trim() : '';
  const target = resolveTargetProgressFile(workspaceRoot, state, convId);
  const failures = [];

  if (!target.found) {
    const hintName = convId ? `YYYYMMDD-HHMM_${convId.slice(0, 8)}.md` : 'YYYYMMDD-HHMM_<任务主题>.md';
    failures.push(
      `未在 ${target.progressDir}/ 中找到当前对话的独立进度清单，请先新建 ${target.progressDir}/${hintName}（记录作者提问、conversation_id 与 - [ ] 任务清单）并逐项完成后勾选。`
    );
  } else {
    try {
      const content = fs.readFileSync(target.filePath, 'utf8');
      const unchecked = findUncheckedTasks(content);
      if (unchecked.length > 0) {
        const preview = unchecked.slice(0, 5).join('；');
        const suffix = unchecked.length > 5 ? ` 等共 ${unchecked.length} 项` : '';
        failures.push(
          `当前对话进度清单 ${target.displayPath} 仍有 ${unchecked.length} 项未勾选（- [ ]）：${preview}${suffix}`
        );
      }
    } catch (err) {
      failures.push(
        `读取进度清单 ${target.displayPath} 失败：${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  if (verifyCmd) {
    const check = runVerifyCommand(verifyCmd, workspaceRoot);
    if (!check.ok) {
      failures.push(check.message);
    }
  }

  if (failures.length === 0) {
    disableState(statePath, state);
    emitAndExit({});
  }

  claimConversationId(statePath, state, convId);

  const reason = `Persistent 持续模式验收未通过（第 ${executionNum + 1}/${maxRetries} 次续跑）：${failures.join('；')} 请继续排查修复、更新 ${target.displayPath} 并重新验收，不要中途停下询问是否继续。`;
  emitAndExit({
    decision: 'continue',
    reason,
  });
}

try {
  main();
} catch {
  emitAndExit({});
}
