# 插件多版本支持

## 文件职责

- `plugins.json`：人工维护的插件身份和仓库登记信息。
- `plugin_details.json`：分支当前 manifest 和展示资源。
- `plugin_versions.json`：工作流生成的版本历史，根对象包含 `schema_version: 1` 和 `plugins`。

每个版本索引条目包含 `id`（登记 ID）、`manifest_id`（稳定的运行时 ID）、`repositoryUrl`、`mode` 和 `versions`。`mode` 为 `releases` 或 `branch`。登记 ID 与 manifest ID 可以不同，后端支持两者查询；不同插件不能共享同一身份。

批准修改申请并更换运行时 ID 时，旧登记 ID 保留为别名，旧身份的 manifest v2 版本从新条目的可安装列表移出，原始快照仍可从 Git 历史查看。只变更仓库地址时保留版本历史。索引同步会清理已改名条目中属于历史别名的旧身份版本；这些版本再次同步时按 ID 不匹配拒绝，不会改写历史 manifest。

每个发布版本保存：

| 字段 | 含义 |
| --- | --- |
| `version` | manifest 的三段式插件版本号 |
| `tag` | 完整 Tag 名，允许 `1.2.3` 或 `v1.2.3` |
| `commit` | 解析 Tag 后的完整 40 位 commit SHA，支持注解 Tag |
| `manifest` | 从该 commit 读取的完整 manifest 快照 |
| `prerelease` | 是否为预发布 |
| `yanked` | 之前已收录但当前被删除或转为草稿的 Release |
| `published_at` | GitHub Release 发布时间 |
| `release_url` | GitHub Release 页面 |
| `release_notes` | GitHub Release 发布说明 |

`ignored_tags` 记录不符合版本规范的 Tag；`rejected_releases` 记录各版本的格式校验失败或已收录 Tag/commit 被修改的原因。被改写的已收录版本保留原快照并标记 `yanked`，不阻断其他版本进入审核；`sync_error` 表示整个插件的同步故障。

同步首次发现 Release 校验失败时，会在插件仓库创建带有 `release-validation-failed` 标签的通知 Issue，列出该版本的错误、Release 和检查的提交。个人仓库会 @ 仓库所有者，组织仓库会 @ 发布 Release 的个人账号。无法确定个人账号时只开单。修复后请更新清单版本并发布对应的新 Release。

同一插件、仓库和版本只通知一次，手动关闭后不重开。索引中已有的失败记录只补发最近 7 天发布的版本。通知不进入审核流程，忽略的 Tag 和同步故障也不会触发通知。

市场不校验 manifest 中 `sdk` 的版本格式、范围顺序或 `99` / `999` 限制，原样保留 SDK 声明，兼容性由宿主判断。插件版本和 `host_application` 范围继续校验。

新增、修改申请与新 Release 共用 manifest 基础校验，检查基础字段类型、HTTP/HTTPS URL、非空字符串能力列表和版本范围顺序。`host_application.max_version` 可省略；新 Release 的 manifest v2 要求声明 `sdk`，不检查其版本范围。已收录快照保留原有校验规则，不因新增字段检查追溯下架；历史 manifest v1 Release 继续兼容。

## 同步与故障处理

首次提交的源码审核固定到当时最新发布的合规版本 Release（按发布时间选择），记录版本号、Tag 和完整 commit。维护者在登记申请中发送 `/approve` 或 `/ap` 时，同时把该审核快照收录到 `plugin_versions.json`，不再为此版本创建重复的 Release 审核。批准前会重新核对 Tag、commit、manifest 和永久拒绝记录；Release 被撤回、Tag 被改写或申请的插件 ID / 仓库改变时停止收录，需要重新核实。审核后新发布的其他版本仍按正常 Release 流程处理。

仅信任审核 App 发布的正式评论中由工作流写入的快照。旧申请没有此快照时保留原有登记行为，Release 仍需独立审核；可先重新审核登记申请以生成快照。首次审核尚未完成或失败时不能复用更早的审核。

每日北京时间 02:00 和 15:00，**Sync Plugin Index** 检查已登记插件的 Release。每个插件新发现的合规版本中，仅按发布时间取最新的 1 个创建 `plugin-release` 审核单，其余记录为跳过，不收录、不补开审核。待审期间出现新 Release 时，先创建新审核单，再关闭同一插件尚未关闭的旧单，并注明被新单取代；旧单版本视为跳过，不写入风险拒绝列表。清理成功后才触发新单审核，每个插件仅保留一个打开的发版审核单。清理失败会在下次同步重试，已关闭旧单不会补开审核，重新打开也不能批准。定时和手动同步均跳过已收录、已有 Issue 或已跳过的版本。历史多版本审核单仅保留去重记录，不再支持重新审核或批量批准。已有单版本审核单可继续处理。

麦麦检查该版本固定 commit 的源码和相对已收录基线的变更，没有基线时完整审核。输出协议 2 的单个 JSON 对象，直接包含版本、commit、源码检查状态、结论、说明和风险列表。仅当 `decision=pass`、已检查源码且风险列表为空时，经 Tag、commit 和 manifest 复核后写入 `plugin_versions.json`，标记 `auto-approved` 并关闭 Issue。

正式审核结果校验后立即保存为收录产物。补充短评生成失败时省略短评；评论发布或诊断上传失败不阻断已保存结果的自动处理。未生成有效收录产物或运行被取消时，不自动收录。

AI 仅做静态审核，工具限于文件读取、搜索和联网查询，不开放命令执行或文件修改。正式审核最多检查 32 轮或 25 分钟，先到即关闭工具，最多再用 5 分钟输出结论；重试共用时间和轮次预算。总计 30 分钟仍未取得结论时生成待人工处理结果，不使用中途回复作为通过依据。补充短评的预算为 4 轮或 2 分钟检查，最多 1 分钟输出。

未通过或证据不足时标记 `needs-manual-review`，不自动拒绝版本。解析失败、目标被修改或收录失败时保留 Issue，等待维护者处理。维护者用独立的 `/approve` 或 `/ap` 批准当前版本，用 `/reject 原因` 永久拒绝当前版本；不再接受指定版本或部分批准。拒绝按插件 ID、仓库和版本号记录在 `blocked_release_versions.json`，同版本修改 Tag、commit 或获得授信后仍不可收录。新版本号继续正常审核，已收录版本保留。

维护者可发送 `/mai_review` 或 `/mr` 重新审核；`plugin-release` 标签选择发布版本审核，其余插件请求进入登记审核。

审核结果会通过独立评论通知开发者，说明当前版本已收录、收录失败或需维护者确认。个人仓库通知所有者，组织仓库通知 Release 发布者；每个 Issue 最多通知一次。

发布审核通过 JSON Schema 约束输出，格式校验失败时最多重试 3 次。结果解析支持 JSON 代码块、前后说明和尾逗号。审核说明、源码检查状态或风险列表缺失时不能直接通过，必须转人工。输出额度为 64,000 token；过长内容在 Issue 中展示摘要，完整结果保留在审核产物中。

`trusted_developers.json` 配置可直接更新发布版的授信开发者。每项使用 GitHub 仓库所有者的数字 ID 和具体仓库名，例如：

```json
[
  { "owner_id": 123456, "repositories": ["developer/plugin-repository"] }
]
```

名单由维护者管理，按 GitHub API 返回的仓库所有者数字 ID 和具体仓库授权；组织仓库使用组织数字 ID。授信版本须通过格式、插件身份和 Tag/commit 一致性检查。

同步和发布审批使用 `MAI_REVIEW_APP_ID`、`MAI_REVIEW_APP_PRIVATE_KEY`，GitHub App 需要读取插件市场内容及写入 Issue 的权限；麦麦审核需要 `STEP_API_KEY`。

同步脚本通过 GitHub API 获取发布信息和创建审核 Issue，不检出或执行第三方插件代码。Release 列表按分页完整读取，manifest 通过解析后的 commit 获取。已收录版本复用原始 manifest 快照并重新检查 Tag 指向。

每个插件独立处理，同步失败保留上次索引并写入 `sync_error`；其他插件继续同步。异常原因公开在索引中，维护者修复后可重跑。撤回标记只在成功获取完整 Release 列表后计算。

本地验证：

```powershell
node --test .github/scripts/*.test.cjs
```

配置 GitHub App 的 `GITHUB_TOKEN`、市场仓库 `GITHUB_REPOSITORY` 和 App 的机器人登录名 `MAI_REVIEW_BOT_LOGIN`（如 `app-name[bot]`）后同步：

```powershell
node .github/scripts/sync_plugin_versions.cjs
```

只重试上次失败或有被拒版本的插件：

```powershell
node .github/scripts/sync_plugin_versions.cjs --retry-errors
```

## 麦麦客户端行为

后端 `GET /api/webui/plugins/releases` 读取索引，通过运行时的 manifest、Host、SDK 校验，为每个版本返回 `compatible`、`reasons`，并给出 `recommended_version`。Python 包及插件依赖在安装前验证。

推荐版本为兼容、未撤回的稳定版本中版本号最高的一项，按数字版本号排序。没有候选时返回不可安装状态。

安装和更新请求示例：

```json
{
  "plugin_id": "example.demo",
  "repository_url": "https://github.com/example/demo",
  "version": "1.2.3",
  "pinned": true
}
```

`version: "latest"` 选择最新兼容稳定版本；指定版本号可选择历史版或兼容预发布。Release 安装使用索引中的仓库和 commit。省略 `version` 使用分支安装；已通过 Release 安装的插件须通过 Release 更新。

发布安装下载指定 Tag，核对 HEAD 与索引 commit，并验证 manifest、入口文件、运行环境和依赖。随后停止插件，保留配置及数据、备份原目录、替换代码并恢复运行。目录替换失败时恢复原目录；运行恢复失败时报告错误。

安装记录保存在插件目录的 `.maibot-release.json`，包含实际版本、commit、仓库与锁定状态。自动更新不会覆盖锁定版本，也不会降级或重装相同版本。手动选择版本时可同时改变安装后的锁定状态。

## 数据与更新边界

- 插件 SDK 的持久数据位于主程序 `data/plugins`，代码替换不会迁移该目录。
- 插件目录中的 `config.toml`、`config_back`、`data` 会保留；Git 插件同时保留未跟踪及被忽略的文件，跳过虚拟环境和运行缓存。
- 非 Git 插件的其他未知文件保留在完整备份目录中，不混入新版本代码。
- 本地已跟踪代码存在修改，或新代码与用户数据路径冲突时，更新会报错。
- 插件目录中的符号链接、目录联接会阻止版本替换。
- 旧目录保存在插件根目录下的 `.update_backups`；降级只切换代码，不自动撤销数据迁移。作者需自行保证数据格式兼容。

版本选择依赖后端发布版本接口和远端 `plugin_versions.json`；索引不可访问时报告错误。使用 `plugin_details.json` 的客户端通过分支安装插件。

新 Release 收录前按固定 commit 检查根目录，不允许包含 `config.toml`；manifest 中插件版本和兼容范围版本号的前两位不允许为 `99` 或 `999`，第三位不受此限制。同一 Release 的配置和 manifest 校验问题会合并记录到 `rejected_releases`，不进入审核；已收录版本不因新增规则追溯下架。
