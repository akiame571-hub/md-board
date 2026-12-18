# Markdown 小黑板 (MD-Board)

粘贴 Markdown 即可生成公开阅读链接，适合分享 AI 回答、技术笔记和代码片段。无需登录，持有链接的人可以阅读和下载原文。

## 功能

- 桌面端双栏实时预览，手机端切换编辑和预览。默认使用深色黑板主题，也可切换到极简纸张，浏览器会记住选择。
- 标题和来源模型可选。留空时，系统从代码块外的首个 Markdown 标题或正文前 20 个字符提取标题。单篇正文上限为 500 KB，按 UTF-8 字节计。
- 支持 GFM 表格、任务列表、语法高亮、KaTeX 公式和按需加载的 Mermaid 图表。AI 常用的 `\(...\)` 与 `\[...\]` 仅在渲染时转换，代码示例保留原样。
- 阅读页提供复制原文、复制给 Agent、下载 `.md` 和基于此新建。复制给 Agent 会在原文外加上标题、来源和提问提示。
- 生产服务为 `/s/:id` 输出标题和 Open Graph 摘要，方便聊天应用预览。通过 `/raw/:id` 获取完整原文。

## 本地开发

使用 Node.js 22 或 24 和 npm。在项目根目录执行以下命令。

```sh
npm install
npm run dev
```

打开 <http://localhost:5173>。Vite 将 `/api` 和 `/raw` 请求代理到本机 3001 端口的 Express 服务。Windows PowerShell 若限制执行脚本，可使用 `npm.cmd` 和 `npx.cmd`。

运行前后端测试并检查前端类型。

```sh
npm test
npx tsc --noEmit
```

构建并启动生产服务。

```sh
npm run build && npm start
```

Vite 将前端写入 `dist/`，TypeScript 编译服务端到 `dist-server/`。生产服务默认在 <http://localhost:3000> 同时提供静态资源、分享页和 API。健康检查路径为 `/api/health`。

## Docker 部署

在装有 Docker 和 Compose 的主机上执行以下命令。

```sh
docker compose up -d --build
```

默认访问宿主机的 3000 端口。Compose 将命名卷 `md_board_data` 挂载到 `/app/data`，用于持久化 SQLite 数据库及其 WAL 文件。

| 环境变量 | 本地生产服务 | Docker Compose |
| --- | --- | --- |
| `PORT` | 服务监听端口，默认 `3000` | 在项目根目录的 `.env` 中设置宿主机端口，容器内固定为 `3000` |
| `DB_PATH` | 默认 `data/md-board.db` | 在 `docker-compose.yml` 的 `environment` 中设置，默认为 `/app/data/md-board.db` |

## Nginx 反向代理

将示例域名和上游端口替换为实际值。`/s/` 交给 Express 生成分享元数据，其他请求（含静态资源、`/api/` 和 `/raw/`）也转发到同一服务。

```nginx
server {
    listen 80;
    server_name md.example.com;
    client_max_body_size 1m;

    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;

    location /s/ {
        proxy_pass http://127.0.0.1:3000;
    }

    location / {
        proxy_pass http://127.0.0.1:3000;
    }
}
```

## 配套 Antigravity 插件

本项目可搭配独立的 Antigravity 侧边栏插件 **[agy-md-board](https://github.com/akiame571-hub/agy-md-board)** 使用：克隆安装后无需 `npm install`，在插件设置中填入你的自建域名（如 `https://md.example.com`），即可直接在 Antigravity 侧边栏内嵌打开、一键注入对话上下文，或让 Agent 通过 MCP 工具自动发布/读取短链。

## 图标与许可

- 模型图标来自 LobeHub 的 Lobe Icons，采用 MIT 许可。[图标项目](https://github.com/lobehub/lobe-icons) · [许可文本](src/assets/models/LICENSE)
- 本项目采用 [MIT License](LICENSE) 开源。
