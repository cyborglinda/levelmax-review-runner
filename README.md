# levelmax-review-runner

LevelMax 的 Gemini 云端审核运行仓库。依据：`cyborglinda/levelmax-growth-platform` 的 `docs/Gemini-API云端审核-任务单.md` v1.3.1 第 2.3 节（Linda 2026-12-16 签字）。

- **不接 Codex，不接其他 App。** 只有 Linda 和 Claude（Linda 授权）能写。改动走 PR，Linda 签字后合并。
- 只有 `workflow_dispatch`，只在 `main` 上跑。
- 密钥：`GEMINI_API_KEY`（真 key，K10a 通过后由 Linda 填）、`PLATFORM_READ_TOKEN`（平台仓库 Contents + Variables 只读）。变量：`GEMINI_CLOUD_REVIEW_ENABLED`。
- key 只在本地代理（系统用户 `keyproxy`）里；agy 以 `agyreviewer` 运行，只拿假 key。

| 文件                                  | 作用                                                                         |
| ------------------------------------- | ---------------------------------------------------------------------------- |
| `.github/workflows/gemini-review.yml` | 三种模式：isolation-check（K10a，无真 key）、injection-drill（K10b）、review |
| `proxy/gemini-proxy.mjs`              | 本地代理：换 key、只转发 Gemini 路径、请求数和 token 硬上限、不记录正文      |
| `proxy/gemini-proxy.test.mjs`         | `node --test proxy/gemini-proxy.test.mjs`                                    |
| `agy-settings.json`                   | agyreviewer 的 agy 设置：`modelProvider: gemini`、strict、九条 deny          |
