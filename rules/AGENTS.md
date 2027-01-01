# Persistent Mode 全局持续执行规范

当用户明确说“开启持续模式”或检测到当前工作区 `.agents/persistent/state.json` 中 `"enabled": true` 时：

1. **开启开关**：若用户说“开启持续模式”且开关尚未开启，更新当前工作区 `.agents/persistent/state.json` 将 `enabled` 设为 `true`（若存在 `.agents/persistent/toggle.mjs` 可直接调用 `node .agents/persistent/toggle.mjs on`）。
2. **按当前对话与每次任务独立建清单（禁止覆盖或混入其他对话）**：
   - 在工作区 `.agents/persistent/progress/` 目录下（若目录不存在则自动创建）为**当前对话的本次提问**单独创建一个 Markdown 文件，命名推荐：`YYYYMMDD-HHMMSS_<8位对话ID>.md`（或 `YYYYMMDD-HHMM_<8位对话ID>.md`；同一对话多轮提问时各自新建独立文件，切勿累积或覆盖旧清单）。
   - 文件顶部 Frontmatter **必须**写入准确的 `conversation_id: <当前对话ID>`（右侧面板会据此严格过滤，仅展示当前对话的工作进度清单，最新默认展开、旧的默认折叠）、`created_at` 与 `question`（作者原始提问），并列出带 `- [ ]` 的任务拆解清单：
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
3. **持续推进**：严禁在任务未全部完成前中途停下询问“是否继续”，每完成一项立即在当前对话的清单文件中勾选为 `- [x]` 并主动自测验证。
4. **关闭模式**：当用户说“关闭持续模式”时，立即将当前工作区 `.agents/persistent/state.json` 的 `enabled` 设为 `false`（优先调用 `node .agents/persistent/toggle.mjs off`）。
5. **面板入口**：仅当用户要求打开/调整持续模式开关面板时，在回复中附带 `[∞ Persistent Mode](sidecar://persistent-mode/panel/)`。
