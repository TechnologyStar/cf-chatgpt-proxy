# CF ChatGPT Proxy

🚀 一个功能强大的 AI API 代理服务，运行在 Cloudflare Workers 上。

## ✨ 功能特性

- **API 代理** - 透传 OpenAI/Claude 等 AI API 请求
- **日志记录** - 完整记录所有对话，支持搜索和导出
- **管理面板** - 精美的 Web UI，支持移动端
- **图片存储** - 自动上传对话中的图片到 R2
- **自动分类** - 根据关键词自动分类对话
- **安全防护** - 敏感词过滤、IP 黑名单、速率限制
- **多模型支持** - 模型映射、模型白名单

## 📦 部署教程

### 前置要求

- Cloudflare 账户（免费版即可）
- Node.js 18+ 和 npm
- 一个 AI API Key（OpenAI/Claude/其他兼容 API）

### 步骤 1：克隆项目

```bash
git clone https://github.com/your-username/cf-chatgpt-proxy.git
cd cf-chatgpt-proxy
npm install
```

### 步骤 2：创建 D1 数据库

```bash
# 登录 Cloudflare（会打开浏览器）
npx wrangler login

# 创建 D1 数据库
npx wrangler d1 create chatgpt-logs

# 记下返回的 database_id，后面要用
```

### 步骤 3：创建 R2 存储桶

```bash
# 创建 R2 存储桶（用于存图片）
npx wrangler r2 bucket create chatgpt-images
```

### 步骤 4：配置项目

```bash
# 复制配置模板
cp wrangler.toml.example wrangler.toml

# 编辑 wrangler.toml，填入：
# - account_id（在 Cloudflare Dashboard 右侧）
# - database_id（步骤 2 创建的）
```

### 步骤 5：设置密钥

```bash
# 设置管理员密码
npx wrangler secret put ADMIN_PASSWORD
# 输入你的密码

# 设置上游 API 地址
npx wrangler secret put UPSTREAM
# 输入你的 API 地址，如：https://api.openai.com

# 设置站点 URL（可选，用于自定义域名）
npx wrangler secret put SITE_URL
# 输入你的 Worker URL 或自定义域名
```

### 步骤 6：部署

```bash
npm run deploy
```

部署成功后会显示你的 Worker URL，如：
```
https://chatgpt-proxy.your-subdomain.workers.dev
```

### 步骤 7：配置 API 客户端

在你的 API 客户端（如 ChatGPT-Next-Web、LobeChat 等）中：

- **API 地址**：`https://chatgpt-proxy.your-subdomain.workers.dev/v1`
- **API Key**：你的原始 API Key
- **模型**：根据你的上游 API 支持

## 🎛️ 管理面板

访问 `https://your-worker.workers.dev/admin`，使用 `ADMIN_PASSWORD` 登录。

### 功能列表

| 功能 | 说明 |
|------|------|
| 📊 仪表盘 | 请求统计、Token 使用、模型分布 |
| 📝 对话日志 | 搜索、查看、导出对话记录 |
| 🚫 IP 黑名单 | 封禁恶意 IP |
| ⏱️ 单 IP 限速 | 对特定 IP 设置单独的速率限制 |
| 📝 敏感词 | 过滤或拦截敏感内容 |
| 🏷️ 分类规则 | 自动分类对话 |
| ⚙️ 设置 | 模型映射、允许的模型等 |

## 🔧 高级配置

### 环境变量

| 变量名 | 必填 | 说明 |
|--------|------|------|
| `ADMIN_PASSWORD` | ✅ | 管理面板密码 |
| `UPSTREAM` | ✅ | 上游 API 地址 |
| `SITE_URL` | ❌ | 站点 URL（用于图片链接） |

### 模型映射

在管理面板的「设置」中，可以配置模型映射：

```json
{
  "gpt-4": "gpt-4-turbo-preview",
  "claude-3": "claude-3-opus-20240229"
}
```

用户请求 `gpt-4` 时，实际会调用 `gpt-4-turbo-preview`。

### 允许的模型

限制用户只能使用特定模型：

```json
["gpt-4", "gpt-3.5-turbo", "claude-3-opus-20240229"]
```

## 📱 自定义域名

### 方法 1：Workers 路由

1. 在 Cloudflare 添加你的域名
2. 在 `wrangler.toml` 中添加：

```toml
[[routes]]
pattern = "api.yourdomain.com/*"
zone_name = "yourdomain.com"
```

3. 重新部署：`npm run deploy`
4. 更新 `SITE_URL` 为你的自定义域名

### 方法 2：Dashboard 配置

1. 进入 Workers & Pages
2. 选择你的 Worker
3. 点击「Settings」→「Triggers」→「Custom Domains」
4. 添加你的域名

## 🔒 安全建议

1. **使用强密码** - `ADMIN_PASSWORD` 至少 16 位
2. **定期更换密码** - 建议每月更换
3. **限制访问** - 使用 Cloudflare Access 或 IP 白名单
4. **监控日志** - 定期检查异常请求
5. **更新上游** - 保持上游 API 地址最新

## 🐛 常见问题

### Q: 部署失败怎么办？

检查 `wrangler.toml` 中的 `account_id` 和 `database_id` 是否正确。

### Q: 管理面板登录不了？

确保 `ADMIN_PASSWORD` 已正确设置：
```bash
npx wrangler secret put ADMIN_PASSWORD
```

### Q: 图片显示不出来？

1. 确保 R2 存储桶已创建
2. 检查 `SITE_URL` 是否正确
3. 图片 URL 格式应为：`https://your-domain/images/xxx`

### Q: 对话没有记录？

- 输入少于 10 字的对话不会记录
- 空回复的对话不会记录
- 检查 D1 数据库是否正常

## 📄 License

MIT License - 自由使用和修改

## 🙏 致谢

- Cloudflare Workers 团队
- 所有贡献者

---

**⚠️ 免责声明**：本项目仅供学习和个人使用。请确保你遵守相关 API 服务商的使用条款。使用本代理产生的任何问题，作者不承担责任。
