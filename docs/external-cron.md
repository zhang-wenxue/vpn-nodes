# 外部定时器触发 GitHub Actions

GitHub Actions 自带的 `schedule` 使用 UTC cron，可能延迟或漏触发。如果 workflow 的 `schedule` 仍不运行，可以用外部定时器每 30 分钟调用一次 `workflow_dispatch` API。

## 1. 创建仅限本仓库的 Fine-grained PAT

1. 打开 <https://github.com/settings/personal-access-tokens/new>
2. Token name：`vpn-nodes-cron`
3. Expiration：建议 90 天或自定义
4. Repository access：**Only select repositories** → 只选 `zhang-wenxue/vpn-nodes`
5. Repository permissions：
   - **Actions: Read and write**
   - Metadata: Read-only（自动包含）
6. 点击 Generate token，复制生成的值（只显示一次）

> 不要把这个 token 提交到仓库、发到聊天里或写到公开页面。

## 2. 用 cron-job.org 定时触发

1. 注册并登录 <https://cron-job.org>
2. 点击 **Create cronjob**
3. 填写：
   - Title：`update vpn nodes`
   - URL：

     ```text
     https://api.github.com/repos/zhang-wenxue/vpn-nodes/actions/workflows/update-nodes.yml/dispatches
     ```

   - Schedule：每 30 分钟（Every 30 minutes）
4. 打开 **Advanced**（高级设置）：
   - Request method：`POST`
   - Headers：

     ```text
     Authorization: Bearer <第 1 步生成的 PAT>
     Accept: application/vnd.github+json
     Content-Type: application/json
     ```

   - Request body：

     ```json
     {"ref":"main"}
     ```
5. 保存并执行一次 **Test / Run now**，返回 HTTP `204` 即成功。
6. 到 GitHub Actions 页面应该能看到一条 `workflow_dispatch` 触发的新运行。

## 3. 备选：Cloudflare Worker Cron

如果不能使用 cron-job.org，可以用 Cloudflare Worker 的 Cron Trigger：

```js
export default {
  async scheduled(event, env, ctx) {
    const res = await fetch(
      "https://api.github.com/repos/zhang-wenxue/vpn-nodes/actions/workflows/update-nodes.yml/dispatches",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.GITHUB_TOKEN}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "vpn-nodes-cron"
        },
        body: JSON.stringify({ ref: "main" })
      }
    );
    if (!res.ok) {
      console.error("dispatch failed", res.status, await res.text());
    }
  }
};
```

- 在 Worker 的 Variables and Secrets 中添加 Secret：`GITHUB_TOKEN` = 第 1 步的 PAT
- Trigger Events → Cron Triggers 设置为：`*/30 * * * *`（或 `7,37 * * * *`）
- 部署后可在 Worker 日志中确认返回状态

## 说明

- workflow 保留自带的 `schedule`（`7,37 * * * *`）作为原生兜底；外部定时器是主方案。
- 如果两边同时触发，`concurrency` 会串行处理，不会同时改写数据；最多多一点重复运行。
- 每次运行约 4–5 分钟，间隔 30 分钟足够。
