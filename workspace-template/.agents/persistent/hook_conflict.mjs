import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SELF_MARKERS = [
  'persistent-mode',
  'persistent-toggle',
  'persistent-stop-guard',
  'stop_guard.mjs',
];

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isSelfText(text) {
  const lower = String(text || '').toLowerCase();
  return SELF_MARKERS.some((marker) => lower.includes(marker));
}

function safeReadJson(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) {
      return null;
    }
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function hasForeignStopEntries(stopList) {
  if (!Array.isArray(stopList) || stopList.length === 0) {
    return false;
  }
  return stopList.some((entry) => {
    try {
      return !isSelfText(JSON.stringify(entry));
    } catch {
      return true;
    }
  });
}

function scanHooksObjectForStop(obj) {
  if (!isPlainObject(obj)) {
    return false;
  }

  // 1. 扁平格式：{ "Stop": [...] } 或 { "stop": [...] }
  if (hasForeignStopEntries(obj.Stop) || hasForeignStopEntries(obj.stop)) {
    return true;
  }

  // 2. 包装格式：{ "hooks": { ... } }
  if (isPlainObject(obj.hooks) && scanHooksObjectForStop(obj.hooks)) {
    return true;
  }

  // 3. Antigravity 原生命名 Hook 格式：{ "<hook-name>": { "enabled": true, "Stop": [...] } }
  for (const [hookName, spec] of Object.entries(obj)) {
    if (hookName === 'hooks' || hookName === 'Stop' || hookName === 'stop') {
      continue;
    }
    if (!isPlainObject(spec)) {
      continue;
    }
    if (spec.enabled === false) {
      continue;
    }
    if (isSelfText(hookName)) {
      continue;
    }
    if (hasForeignStopEntries(spec.Stop) || hasForeignStopEntries(spec.stop)) {
      return true;
    }
  }

  return false;
}

export function hasStopHook(hooksJson) {
  try {
    return scanHooksObjectForStop(hooksJson);
  } catch {
    return false;
  }
}

function collectAgyCmdCandidateFiles(pluginDir, { pluginName = '', agyCmdStateDirs, env = process.env } = {}) {
  const candidates = [];
  const add = (filePath) => {
    if (typeof filePath === 'string' && filePath.trim()) {
      candidates.push(path.resolve(filePath.trim()));
    }
  };

  if (Array.isArray(agyCmdStateDirs)) {
    for (const dir of agyCmdStateDirs) {
      if (typeof dir === 'string' && dir.trim()) {
        add(path.join(dir.trim(), 'settings.json'));
        add(path.join(dir.trim(), 'state.json'));
        add(path.join(dir.trim(), 'config.json'));
      }
    }
  }

  const e = env && typeof env === 'object' ? env : {};
  if (typeof e.AGY_CMD_STATE_DIR === 'string' && e.AGY_CMD_STATE_DIR.trim()) {
    add(path.join(e.AGY_CMD_STATE_DIR.trim(), 'settings.json'));
  }

  const geminiRoots = [];
  if (typeof e.ANTIGRAVITY_GEMINI_DIR === 'string' && e.ANTIGRAVITY_GEMINI_DIR.trim()) {
    geminiRoots.push(path.resolve(e.ANTIGRAVITY_GEMINI_DIR.trim()));
  }
  if (typeof e.GEMINI_HOME === 'string' && e.GEMINI_HOME.trim()) {
    const resolved = path.resolve(e.GEMINI_HOME.trim());
    geminiRoots.push(path.basename(resolved).toLowerCase() === '.gemini' ? resolved : path.join(resolved, '.gemini'));
  }
  try {
    const home = os.homedir();
    if (home) {
      geminiRoots.push(path.join(home, '.gemini'));
    }
  } catch {}

  const folderNames = ['agy-cmd'];
  if (pluginName && !folderNames.includes(pluginName)) {
    folderNames.push(pluginName);
  }
  const baseName = pluginDir ? path.basename(pluginDir) : '';
  if (baseName && !folderNames.includes(baseName)) {
    folderNames.push(baseName);
  }

  // agy-cmd v2.x 实测真实路径：~/.gemini/antigravity/plugin_data/agy-cmd/settings.json
  for (const geminiRoot of geminiRoots) {
    for (const appDir of ['antigravity', 'antigravity-ide', 'antigravity-cli']) {
      for (const folder of folderNames) {
        add(path.join(geminiRoot, appDir, 'plugin_data', folder, 'settings.json'));
      }
    }
  }

  // 兼容旧版本或插件目录内配置文件
  if (pluginDir) {
    add(path.join(pluginDir, 'settings.json'));
    add(path.join(pluginDir, 'state.json'));
    add(path.join(pluginDir, 'config.json'));
  }
  for (const geminiRoot of geminiRoots) {
    add(path.join(geminiRoot, 'config', 'agy-cmd-config.json'));
  }

  const deduped = [];
  const seen = new Set();
  for (const p of candidates) {
    const key = process.platform === 'win32' ? p.toLowerCase() : p;
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(p);
    }
  }
  return deduped;
}

export function inspectAgyCmdActive(pluginDir, options = {}) {
  try {
    const candidateFiles = collectAgyCmdCandidateFiles(pluginDir, options);
    for (const file of candidateFiles) {
      const data = safeReadJson(file);
      if (!data) {
        continue;
      }

      // agy-cmd v2.x 真实字段：autoRetryMode ("off" | "count" | "infinite")、autoRetryMax (1..50)、autoRetryScope ("smart" | "all_failures" | "goal_only")
      const hasV2Fields =
        typeof data.autoRetryMode === 'string' ||
        data.autoRetryMax !== undefined ||
        typeof data.autoRetryScope === 'string';
      if (hasV2Fields) {
        const mode =
          typeof data.autoRetryMode === 'string' && data.autoRetryMode.trim()
            ? data.autoRetryMode.trim().toLowerCase()
            : 'count';
        const rawMax = Number(data.autoRetryMax);
        const max = Number.isFinite(rawMax) ? Math.floor(rawMax) : 3;
        const scope =
          typeof data.autoRetryScope === 'string' && data.autoRetryScope.trim()
            ? data.autoRetryScope.trim().toLowerCase()
            : 'smart';

        const enabled = mode === 'infinite' || (mode === 'count' && max > 0);
        const isTriggerOnly = scope === 'goal_only';
        const modeDetail = mode === 'count' ? `count(${max}次)` : mode;

        return {
          known: true,
          active: enabled && !isTriggerOnly,
          detail: `autoRetryMode=${modeDetail}, autoRetryScope=${scope}`,
          file,
        };
      }

      // 向下兼容旧版/别名字段
      const limit = data.autoRetry ?? data.retryLimit ?? data.auto_retry;
      const scope = data.retryScope ?? data.retry_scope;
      if (limit !== undefined) {
        const normLimit = typeof limit === 'string' ? limit.trim().toLowerCase() : limit;
        const enabled =
          normLimit === 'infinite' ||
          normLimit === true ||
          (typeof normLimit === 'number' && Number.isFinite(normLimit) && normLimit > 0);
        const normScope = typeof scope === 'string' ? scope.trim().toLowerCase() : '';
        const isTriggerOnly = normScope === 'goal_only';
        return {
          known: true,
          active: enabled && !isTriggerOnly,
          detail: `limit=${limit}, scope=${normScope || 'default'}`,
          file,
        };
      }
    }

    // agy-cmd 首次安装尚未落盘 settings.json 时，默认即启用 autoRetryMode="count"(3次), autoRetryScope="smart"
    return {
      known: false,
      active: true,
      detail: '未检测到自定义 settings.json，按 agy-cmd 默认启用状态（3次/smart）提示',
      file: null,
    };
  } catch {
    return {
      known: false,
      active: true,
      detail: '读取状态异常，按保守提示处理',
      file: null,
    };
  }
}

function defaultPluginRoots(env = process.env) {
  const roots = [];
  const add = (dir) => {
    if (typeof dir === 'string' && dir.trim()) {
      roots.push(path.resolve(dir.trim()));
    }
  };
  const e = env && typeof env === 'object' ? env : {};
  if (typeof e.ANTIGRAVITY_GEMINI_DIR === 'string' && e.ANTIGRAVITY_GEMINI_DIR.trim()) {
    add(path.join(e.ANTIGRAVITY_GEMINI_DIR.trim(), 'config', 'plugins'));
    add(path.join(e.ANTIGRAVITY_GEMINI_DIR.trim(), 'antigravity', 'plugins'));
  }
  try {
    const home = os.homedir();
    if (home) {
      add(path.join(home, '.gemini', 'config', 'plugins'));
      add(path.join(home, '.gemini', 'antigravity', 'plugins'));
    }
  } catch {}

  const deduped = [];
  const seen = new Set();
  for (const r of roots) {
    const key = process.platform === 'win32' ? r.toLowerCase() : r;
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(r);
    }
  }
  return deduped;
}

export function detectStopHookConflicts({ workspaceDir, pluginRoots, agyCmdStateDirs, env } = {}) {
  try {
    const warnings = [];
    const seen = new Set();

    // 1. 检查工作区 .agents/hooks.json
    if (typeof workspaceDir === 'string' && workspaceDir.trim()) {
      const wsHooks = safeReadJson(path.join(workspaceDir.trim(), '.agents', 'hooks.json'));
      if (hasStopHook(wsHooks)) {
        warnings.push({
          source: 'workspace:.agents/hooks.json',
          severity: 'medium',
          message:
            '当前工作区 .agents/hooks.json 中存在其他 Stop Hook，与 Persistent 模式同时生效可能产生拦截冲突。',
          suggestion: '请确认该 Stop Hook 不会与持续执行循环互相抢答。',
        });
      }
    }

    // 2. 扫描全局插件目录（兼容 ~/.gemini/config/plugins 与 ~/.gemini/antigravity/plugins）
    const roots = Array.isArray(pluginRoots) ? pluginRoots : defaultPluginRoots(env);

    for (const root of roots) {
      let entries = [];
      try {
        if (!root || !fs.existsSync(root)) {
          continue;
        }
        entries = fs.readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (!entry.isDirectory()) {
          continue;
        }
        const name = entry.name;
        const lowerName = name.toLowerCase();
        if (isSelfText(lowerName)) {
          continue;
        }
        if (seen.has(lowerName)) {
          continue;
        }

        const pluginDir = path.join(root, name);
        const hookCandidates = [
          path.join(pluginDir, 'hooks.json'),
          path.join(pluginDir, 'hooks', 'hooks.json'),
          path.join(pluginDir, '.agents', 'hooks.json'),
        ];
        const matched = hookCandidates.some((p) => hasStopHook(safeReadJson(p)));
        if (!matched) {
          continue;
        }
        seen.add(lowerName);

        const pluginMeta = safeReadJson(path.join(pluginDir, 'plugin.json'));
        const metaName = typeof pluginMeta?.name === 'string' ? pluginMeta.name.trim().toLowerCase() : '';
        const isAgyCmd = lowerName.includes('agy-cmd') || metaName.includes('agy-cmd');

        if (isAgyCmd) {
          const status = inspectAgyCmdActive(pluginDir, {
            pluginName: name,
            agyCmdStateDirs,
            env,
          });
          if (status.active) {
            warnings.push({
              source: name,
              severity: 'high',
              message: `检测到 ${name} 已开启失败自动重试（${status.detail}），与 Persistent 模式双开会导致两个 Stop Hook 互相抢拦截。`,
              suggestion: '建议先在 agy-cmd 面板中将「失败自动重试」切为「不用重试」或「仅口令触发」。',
            });
          }
        } else {
          warnings.push({
            source: name,
            severity: 'medium',
            message: `检测到插件 ${name} 也注册了 Stop Hook，若其自动重试处于开启状态，可能与 Persistent 模式冲突。`,
            suggestion: `如遇异常循环，请先临时关闭 ${name} 的结束拦截功能。`,
          });
        }
      }
    }

    return { hasConflict: warnings.length > 0, warnings };
  } catch {
    return { hasConflict: false, warnings: [] };
  }
}
