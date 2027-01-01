'use strict';

const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
const { detectStopHookConflicts } = require('./hook_conflict');

const STATE_REL_SEGMENTS = ['.agents', 'persistent', 'state.json'];
const DEFAULT_STATE = {
  enabled: false,
  max_retries: 5,
  progress_file: 'PROGRESS.md',
  verify_cmd: '',
  conversation_id: '',
};

/**
 * 获取当前主工作区根路径；未打开工作区时返回 null。
 * @returns {string | null}
 */
function getWorkspaceRoot() {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return null;
  }
  return folders[0].uri.fsPath;
}

/**
 * 获取当前工作区 state.json 绝对路径。
 * @returns {string | null}
 */
function getStateFilePath() {
  const root = getWorkspaceRoot();
  if (!root) {
    return null;
  }
  return path.join(root, ...STATE_REL_SEGMENTS);
}

/**
 * 安全读取 state.json，永不抛未捕获异常。
 * @param {string} statePath
 * @returns {{ exists: boolean, corrupted: boolean, state: object, error?: string }}
 */
function readStateSafe(statePath) {
  if (!fs.existsSync(statePath)) {
    return {
      exists: false,
      corrupted: false,
      state: { ...DEFAULT_STATE },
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

/**
 * 写入格式化 JSON（UTF-8），必要时自动创建父目录。
 * @param {string} statePath
 * @param {object} state
 */
function writeState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

/**
 * 扩展激活入口。
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
  const statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Left,
    100
  );
  statusBarItem.command = 'persistentToggle.toggle';
  context.subscriptions.push(statusBarItem);

  let refreshTimer = null;

  function refreshStatusBar() {
    const statePath = getStateFilePath();
    if (!statePath) {
      statusBarItem.hide();
      return;
    }

    const info = readStateSafe(statePath);
    if (info.corrupted) {
      statusBarItem.text = '$(infinity) Persistent: OFF';
      statusBarItem.backgroundColor = undefined;
      statusBarItem.tooltip = `state.json 解析失败：${info.error}\n请检查 .agents/persistent/state.json`;
      statusBarItem.show();
      return;
    }

    const enabled = info.state.enabled === true;
    const maxRetries =
      typeof info.state.max_retries === 'number' && Number.isFinite(info.state.max_retries)
        ? info.state.max_retries
        : DEFAULT_STATE.max_retries;
    const verifyCmd =
      typeof info.state.verify_cmd === 'string' && info.state.verify_cmd.trim() !== ''
        ? info.state.verify_cmd.trim()
        : '（空，仅检查 PROGRESS.md）';

    if (enabled) {
      statusBarItem.text = '$(infinity) Persistent: ON';
      statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
      statusBarItem.tooltip = [
        '持续执行模式已开启（点击关闭）',
        `max_retries: ${maxRetries}`,
        `verify_cmd: ${verifyCmd}`,
      ].join('\n');
    } else {
      statusBarItem.text = '$(infinity) Persistent: OFF';
      statusBarItem.backgroundColor = undefined;
      statusBarItem.tooltip = '点击开启持续执行模式';
    }

    statusBarItem.show();
  }

  function scheduleRefresh() {
    if (refreshTimer) {
      clearTimeout(refreshTimer);
    }
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      refreshStatusBar();
    }, 50);
  }

  // 点击切换命令
  const toggleCmd = vscode.commands.registerCommand('persistentToggle.toggle', () => {
    const statePath = getStateFilePath();
    if (!statePath) {
      vscode.window.showWarningMessage('当前未打开工作区文件夹，无法切换 Persistent 持续执行模式。');
      return;
    }

    const info = readStateSafe(statePath);
    if (info.corrupted) {
      vscode.window.showErrorMessage(
        `无法切换 Persistent 模式：.agents/persistent/state.json JSON 损坏（${info.error}），请先手动修复或重置该文件。`
      );
      refreshStatusBar();
      return;
    }

    try {
      const nextEnabled = info.exists ? !(info.state.enabled === true) : true;
      const nextState = info.exists
        ? {
            ...info.state,
            enabled: nextEnabled,
            ...(nextEnabled ? {} : { conversation_id: '' }),
          }
        : { ...DEFAULT_STATE, enabled: true };
      if (!nextEnabled && 'session_id' in nextState) {
        nextState.session_id = '';
      }
      writeState(statePath, nextState);
      refreshStatusBar();
      if (nextEnabled) {
        try {
          const conflicts = detectStopHookConflicts({ workspaceDir: getWorkspaceRoot() });
          if (conflicts && conflicts.hasConflict && Array.isArray(conflicts.warnings) && conflicts.warnings.length > 0) {
            const first = conflicts.warnings[0];
            const extra =
              conflicts.warnings.length > 1
                ? `（另有 ${conflicts.warnings.length - 1} 项潜在冲突）`
                : '';
            vscode.window.showWarningMessage(
              `Persistent 模式已开启，但检测到 Stop Hook 冲突：${first.message}${first.suggestion ? ' ' + first.suggestion : ''}${extra}`
            );
          }
        } catch {}
      }
    } catch (err) {
      vscode.window.showErrorMessage(
        `写入 .agents/persistent/state.json 失败：${err instanceof Error ? err.message : String(err)}`
      );
    }
  });

  // 快捷参数配置命令
  const configureCmd = vscode.commands.registerCommand('persistentToggle.configure', async () => {
    const statePath = getStateFilePath();
    if (!statePath) {
      vscode.window.showWarningMessage('当前未打开工作区文件夹，无法配置 Persistent 持续执行模式。');
      return;
    }

    const info = readStateSafe(statePath);
    if (info.corrupted) {
      vscode.window.showErrorMessage(
        `无法配置 Persistent 模式：.agents/persistent/state.json JSON 损坏（${info.error}），请先手动修复该文件。`
      );
      return;
    }

    const currentMax =
      typeof info.state.max_retries === 'number' && Number.isFinite(info.state.max_retries)
        ? String(Math.floor(info.state.max_retries))
        : String(DEFAULT_STATE.max_retries);
    const currentCmd =
      typeof info.state.verify_cmd === 'string' ? info.state.verify_cmd : DEFAULT_STATE.verify_cmd;

    const maxInput = await vscode.window.showInputBox({
      title: 'Persistent Mode 配置 (1/2)',
      prompt: '设置防死循环最大续跑次数 (max_retries)',
      value: currentMax,
      placeHolder: '5',
      validateInput(val) {
        const trimmed = val.trim();
        if (!/^\d+$/.test(trimmed) || Number.parseInt(trimmed, 10) < 1) {
          return '请输入大于等于 1 的正整数';
        }
        return null;
      },
    });
    if (maxInput === undefined) {
      return;
    }

    const cmdInput = await vscode.window.showInputBox({
      title: 'Persistent Mode 配置 (2/2)',
      prompt: '设置终端验收命令 (verify_cmd)，留空则仅检查 PROGRESS.md',
      value: currentCmd,
      placeHolder: '例如: npm test（留空仅检查进度清单）',
    });
    if (cmdInput === undefined) {
      return;
    }

    try {
      const baseState = info.exists ? { ...DEFAULT_STATE, ...info.state } : { ...DEFAULT_STATE };
      const nextState = {
        ...baseState,
        max_retries: Number.parseInt(maxInput.trim(), 10),
        verify_cmd: cmdInput.trim(),
      };
      writeState(statePath, nextState);
      refreshStatusBar();
      vscode.window.showInformationMessage(
        `Persistent 配置已更新：max_retries=${nextState.max_retries}，verify_cmd=${nextState.verify_cmd || '(空)'}`
      );
    } catch (err) {
      vscode.window.showErrorMessage(
        `保存 .agents/persistent/state.json 失败：${err instanceof Error ? err.message : String(err)}`
      );
    }
  });

  // 双向实时同步监听器
  const watcher = vscode.workspace.createFileSystemWatcher('**/.agents/persistent/state.json');
  watcher.onDidCreate(scheduleRefresh);
  watcher.onDidChange(scheduleRefresh);
  watcher.onDidDelete(scheduleRefresh);

  const folderListener = vscode.workspace.onDidChangeWorkspaceFolders(() => {
    refreshStatusBar();
  });

  context.subscriptions.push(toggleCmd, configureCmd, watcher, folderListener, {
    dispose() {
      if (refreshTimer) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
    },
  });

  refreshStatusBar();
}

function deactivate() {}

module.exports = {
  activate,
  deactivate,
};
