# Persistent 持续执行模式规范

本工作区已接入基于 `.agents/persistent/state.json` 与 `Stop` Hook 的持续执行模式（Persistent Mode）。

## 触发条件
满足以下任一条件时，必须立即进入持续执行规范：
1. 用户明确说出“开启持续模式”或等效指令（若尚未开启开关，先执行 `node .agents/persistent/toggle.mjs on` 并透传用户指定的 `--max` / `--cmd` 参数）。
2. 检查到工作区 `.agents/persistent/state.json` 中 `"enabled": true`。

## 持续执行行为准则
1. **按当前对话与每次任务独立建清单（禁止覆盖或混入其他对话）**：
   - 开始执行前，先在 `.agents/persistent/progress/` 目录下（若不存在则自动创建）为当前对话的本次提问新建独立的 Markdown 清单文件，命名推荐：`YYYYMMDD-HHMMSS_<8位对话ID>.md`（或 `YYYYMMDD-HHMM_<8位对话ID>.md`；同一对话多轮提问时各自新建文件，切勿覆盖旧清单）。
   - 清单顶部 Frontmatter **必须**写入准确的 `conversation_id: <当前对话ID>`（右侧面板会据此严格过滤，仅展示当前对话的工作进度清单，最新默认展开、旧的默认折叠）、`created_at` 与 `question`（作者原始提问），再列出带 `- [ ]` 的任务拆解清单：
     ```markdown
     ---
     conversation_id: <当前对话ID>
     created_at: YYYY-MM-DD HH:mm
     question: <用户的原始提问>
     ---

     # <任务标题>

     > **用户提问**：<用户的原始提问>

     - [ ] 子任务 1
     - [ ] 子任务 2
     ```
2. **严禁中途停下询问**：在当前对话清单的所有 `- [ ]` 任务全部完成且 `verify_cmd`（若非空）通过前，**禁止**中途暂停并询问“是否继续”，必须连续自主推进、定位报错并修复。
3. **完成即勾选并主动自测**：每完成一个子项，立即将当前对话清单对应条目改为 `- [x]`，并主动执行测试或验证命令确认结果。
4. **响应 Stop Hook 拦截**：若 `Stop` Hook 拦截并返回 `reason`，按提示逐项修复剩余未勾选条目或验收报错后再收尾。
5. **完工归零**：当前对话清单全部勾选且验收命令通过后，结束回复时 `Stop` Hook 会自动将 `state.json` 的 `enabled` 复位为 `false`。

## 关闭持续模式
- 当用户明确说出“关闭持续模式”时，**立即执行**：
  ```bash
  node .agents/persistent/toggle.mjs off
  ```
  随后向用户确认开关已关闭。
