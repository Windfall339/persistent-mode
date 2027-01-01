#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectStopHookConflicts } from './hook_conflict.mjs';

const DEFAULT_STATE = {
  enabled: false,
  max_retries: 5,
  progress_dir: '.agents/persistent/progress',
  progress_file: '',
  verify_cmd: '',
  conversation_id: '',
  started_at: '',
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getWorkspaceRoot() {
  if (process.env.PERSISTENT_ROOT) {
    return path.resolve(process.env.PERSISTENT_ROOT);
  }
  return path.resolve(__dirname, '..', '..');
}

function getStatePath() {
  return path.join(getWorkspaceRoot(), '.agents', 'persistent', 'state.json');
}

function readExistingState(statePath) {
  if (!fs.existsSync(statePath)) {
    return { exists: false, corrupted: false, state: { ...DEFAULT_STATE } };
  }
  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, corrupted: true, state: { ...DEFAULT_STATE }, error: 'state.json 根节点不是 JSON 对象' };
    }
    return {
      exists: true,
      corrupted: false,
      state: { ...DEFAULT_STATE, ...parsed },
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

function writeState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

function parsePositiveInt(value, flagName) {
  if (!/^\d+$/.test(String(value))) {
    throw new Error(`${flagName} 需要正整数，收到: ${value}`);
  }
  const num = Number.parseInt(String(value), 10);
  if (!Number.isInteger(num) || num < 1) {
    throw new Error(`${flagName} 必须大于等于 1，收到: ${value}`);
  }
  return num;
}

function printStatus(statePath, info) {
  const { exists, corrupted, state, error } = info;
  if (!exists) {
    console.log(`Persistent Mode: OFF (state.json 尚未创建)`);
    console.log(`Path: ${statePath}`);
    return;
  }
  if (corrupted) {
    console.error(`Persistent Mode: ERROR (state.json 解析失败: ${error})`);
    console.error(`Path: ${statePath}`);
    process.exitCode = 1;
    return;
  }
  console.log(`Persistent Mode: ${state.enabled ? 'ON' : 'OFF'}`);
  console.log(`max_retries:     ${state.max_retries}`);
  console.log(`progress_dir:    ${state.progress_dir || '.agents/persistent/progress'}`);
  console.log(`verify_cmd:      ${state.verify_cmd || '(空，仅检查当前对话进度清单)'}`);
  console.log(`conversation_id: ${state.conversation_id || '(未绑定，主对话首次触发时自动认领)'}`);
  console.log(`Path:            ${statePath}`);
}

function printConflictWarnings(warnings) {
  if (!Array.isArray(warnings) || warnings.length === 0) {
    return;
  }
  console.warn('');
  console.warn(`⚠ 检测到可能冲突的 Stop Hook（共 ${warnings.length} 项，不影响 Persistent 模式开启）：`);
  warnings.forEach((item, idx) => {
    const level = String(item.severity || 'medium').toUpperCase();
    console.warn(`  ${idx + 1}. [${level}] ${item.source}: ${item.message}`);
    if (item.suggestion) {
      console.warn(`     建议：${item.suggestion}`);
    }
  });
}

function printUsage() {
  console.log(`用法:
  node .agents/persistent/toggle.mjs on [--max 5] [--cmd "验收命令"] [--progress-dir ".agents/persistent/progress"] [--conv-id "主对话ID"]
  node .agents/persistent/toggle.mjs off
  node .agents/persistent/toggle.mjs status`);
}

function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const statePath = getStatePath();

  if (!cmd || cmd === '-h' || cmd === '--help') {
    printUsage();
    return;
  }

  const info = readExistingState(statePath);

  if (cmd === 'status') {
    printStatus(statePath, info);
    return;
  }

  if (cmd === 'off') {
    if (info.corrupted) {
      console.error(`警告: 原 state.json 已损坏 (${info.error})，已使用默认配置复位并关闭。`);
    }
    const nextState = { ...info.state, enabled: false, conversation_id: '', started_at: '' };
    if ('session_id' in nextState) {
      nextState.session_id = '';
    }
    writeState(statePath, nextState);
    printStatus(statePath, { exists: true, corrupted: false, state: nextState });
    return;
  }

  if (cmd === 'on') {
    if (info.corrupted) {
      console.error(`警告: 原 state.json 已损坏 (${info.error})，已基于默认配置重建并开启。`);
    }
    const nextState = {
      ...info.state,
      enabled: true,
      progress_dir: info.state.progress_dir || DEFAULT_STATE.progress_dir,
      started_at: new Date().toISOString(),
    };
    const rest = args.slice(1);

    for (let i = 0; i < rest.length; i++) {
      const token = rest[i];
      if (token === '--max') {
        if (i + 1 >= rest.length) throw new Error('--max 缺少参数值');
        nextState.max_retries = parsePositiveInt(rest[++i], '--max');
      } else if (token.startsWith('--max=')) {
        nextState.max_retries = parsePositiveInt(token.slice('--max='.length), '--max');
      } else if (token === '--cmd') {
        if (i + 1 >= rest.length) throw new Error('--cmd 缺少参数值');
        nextState.verify_cmd = rest[++i];
      } else if (token.startsWith('--cmd=')) {
        nextState.verify_cmd = token.slice('--cmd='.length);
      } else if (token === '--progress-dir') {
        if (i + 1 >= rest.length) throw new Error('--progress-dir 缺少参数值');
        nextState.progress_dir = rest[++i].trim();
      } else if (token.startsWith('--progress-dir=')) {
        nextState.progress_dir = token.slice('--progress-dir='.length).trim();
      } else if (token === '--progress') {
        if (i + 1 >= rest.length) throw new Error('--progress 缺少参数值');
        nextState.progress_file = rest[++i];
      } else if (token.startsWith('--progress=')) {
        nextState.progress_file = token.slice('--progress='.length);
      } else if (token === '--conv-id' || token === '--conversation-id') {
        if (i + 1 >= rest.length) throw new Error(`${token} 缺少参数值`);
        nextState.conversation_id = rest[++i].trim();
      } else if (token.startsWith('--conv-id=')) {
        nextState.conversation_id = token.slice('--conv-id='.length).trim();
      } else if (token.startsWith('--conversation-id=')) {
        nextState.conversation_id = token.slice('--conversation-id='.length).trim();
      } else {
        throw new Error(`未知参数: ${token}`);
      }
    }

    const dirAbs = path.resolve(getWorkspaceRoot(), nextState.progress_dir || DEFAULT_STATE.progress_dir);
    fs.mkdirSync(dirAbs, { recursive: true });
    writeState(statePath, nextState);
    printStatus(statePath, { exists: true, corrupted: false, state: nextState });
    try {
      const conflicts = detectStopHookConflicts({ workspaceDir: getWorkspaceRoot() });
      if (conflicts && conflicts.hasConflict) {
        printConflictWarnings(conflicts.warnings);
      }
    } catch {}
    return;
  }

  throw new Error(`未知子命令: ${cmd}`);
}

try {
  main();
} catch (err) {
  console.error(`错误: ${err instanceof Error ? err.message : String(err)}`);
  printUsage();
  process.exit(1);
}
