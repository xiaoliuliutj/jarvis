# 历史文档归档

这里统一存放**过时或临时的旧文档**。过期文档不删除，统一移动到本目录；每份文档在下方索引里标注**归档日期**和**用途 / 为什么归档**。

以后整理文档时同样处理：需要移出的文档用 `git mv` 移入本目录，在本表追加一行（整理日期 + 文档是干什么的），并在文件标题下补一条 `已归档（YYYY-MM-DD）：...` 说明。

当前实现以根目录的 [README.md](../../README.md)、[REQUIREMENTS.md](../../REQUIREMENTS.md) 和代码为准；开发方向见 [development-directions.md](../development-directions.md)。

## 归档索引

| 文件 | 归档日期 | 说明 |
|---|---|---|
| `REQUIREMENTS-2026-11-19.md` | 2026-12-22 | 2026-11-19 版多用户后端需求与实现方案；已由新版 [REQUIREMENTS.md](../../REQUIREMENTS.md) 取代 |
| `app-product-plan.md` | 2026-12-22 | App 早期产品方案 v1（当时定位为测试/备用入口）；现以 README / app/README 为准 |
| `app-tech-plan.md` | 2026-12-22 | App 早期技术实现方案 v1（P0/P1/P2 规划）；当前实现见 app/README.md 与 REQUIREMENTS.md |
| `enterprise-agent-platform.md` | 2026-12-22 | 企业级 Agent 平台长期方向文档；该方向已停止推进 |
| `COMPLETE_DESIGN.md` | 2026-11-20 | 旧的权限/会话设计，仍提到 `isMain`、adapter 锚会话 |
| `DESIGN_DOCUMENT.md` | 2026-11-20 | 旧的 PC/微信双渲染栈设计，当前已统一为 ConversationService |
| `UI-design-spec.md` | 2026-11-20 | 旧的 220px 侧栏、紫色主题和新建会话按钮 UI |
| `bridge-server-design.md` | 2026-11-20 | 旧的 adapter-manager / anchor-session 方案 |
| `future-capabilities.md` | 2026-11-20 | 旧的后续能力扩展计划（图像/视频/语音等，多数已实现或被替代） |
| `deep-dive-claude-code/` | 2026-11-20 | 外部参考书（Claude Code 深度解析，42MB，不入库、仅本地保留） |
