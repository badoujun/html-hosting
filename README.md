# 静态 HTML 托管与版本发布服务

单进程 Node/TypeScript 服务，用 slug 托管多个静态站点，并为每个站点保留不可变的发布版本历史。单 HTML 是一个只含 `index.html` 的站点；多 HTML 与资源是同一站点的多文件快照。每次发布产生一个版本，可回滚到任意旧版本，后续发布继续递增版本号。

- 公开页面跑在 `PUBLIC_PORT`（默认 `8080`），无需认证。
- 管理页、管理 API 与 MCP 跑在 `CONTROL_PORT`（默认 `8081`），共用启动时生成的一个 Bearer token。
- 公开站点与控制面端口不同，属于不同浏览器源；管理 token 不会暴露给用户发布的 HTML。
- SQLite 元数据与按内容去重的文件 blob 全部保存在 `/data` 卷内。

## 快速启动

### Docker Compose

```bash
docker compose up -d --build
docker compose logs -f html-hosting
```

首次启动会在日志中输出：

```text
[startup] MCP/admin token: <token>
```

取出 token：

```bash
docker compose logs html-hosting | grep 'MCP/admin token:' | tail -1
```

管理页：<http://localhost:8081/admin/>（Compose 默认只把控制端口绑定到本机回环地址 `127.0.0.1:8081`）。  
公开站点：`http://localhost:8080/s/<slug>/`。  
MCP 端点：`http://localhost:8081/mcp`，请求头 `Authorization: Bearer <token>`。

### docker run

```bash
docker volume create html-hosting-data
docker run -d --name html-hosting \
  -p 8080:8080 \
  -p 127.0.0.1:8081:8081 \
  -v html-hosting-data:/data \
  -e PUBLIC_BASE_URL=http://localhost:8080 \
  --restart unless-stopped \
  static-html-hosting
```

自行构建镜像：

```bash
docker build -t static-html-hosting .
docker logs html-hosting | grep 'MCP/admin token:' | tail -1
```

如果控制面需要从其他机器访问，可把端口改为 `-p 8081:8081`，或通过带 TLS 的反向代理暴露控制域名；不要把 `8081` 直接暴露到不可信网络。

### 本地开发

需要 Node 22+。

```bash
npm ci
npm run dev
# 或
npm run typecheck && npm test && npm run build && npm start
```

## Token 与认证

未设置 `HOSTING_TOKEN` 时，首次启动生成 32 字节随机 token，写入 `${DATA_DIR}/token`（权限 `0600`），并在每次启动日志中打印：

```text
[startup] MCP/admin token: <token>
```

重启会复用同一个 token 文件。删除该文件或修改 `HOSTING_TOKEN` 可轮换 token。

设置环境变量可覆盖文件 token，此时不会读取或写入 `${DATA_DIR}/token`，日志只输出：

```text
[startup] using HOSTING_TOKEN from environment
```

`HOSTING_TOKEN` 必须是非空可见 ASCII（`0x21`–`0x7e`，不含空白）。MCP 和管理 API 都要求：

```http
Authorization: Bearer <token>
```

服务不提供任何返回 token 的 HTTP 端点。比较 token 时对双方做 SHA-256 后使用恒定时间比较。管理页只在当前页面内存中保存 token，不写入 `localStorage`、`sessionStorage`、cookie 或 URL；刷新页面后必须重新输入。

## 公开访问与 URL

| 用途 | URL |
|---|---|
| 当前版本 | `${PUBLIC_BASE_URL}/s/<slug>/` |
| 指定版本 | `${PUBLIC_BASE_URL}/v/<slug>/<version>/` |
| 健康检查 | `http://<host>:8080/healthz`（公开）、`http://<host>:8081/healthz`（控制） |

- 当前站点路径返回 `Cache-Control: no-cache`；版本路径返回 `Cache-Control: public, max-age=31536000, immutable`。
- 响应带 `ETag: "<blob sha256>"`，支持 `If-None-Match` 返回 `304`，`HEAD` 返回相同头、无响应体。
- 根路径或目录路径映射到版本的入口文件（默认 `index.html`），其余按清单中的精确路径查找；不列目录、不拼接用户路径访问文件系统。
- 不重写 HTML、不注入 `<base>`、不设置 CSP、不启用 CORS。请使用相对链接（如 `./assets/app.css`）或带站点前缀的绝对链接（如 `/s/my-site/assets/app.css`）。根绝对路径（如 `/app.css`）不在站点前缀下，会 404。
- 指定版本路径下，相对链接会自然解析到该版本，适合固定版本展示。
- 入口必须是版本根目录下的 `.html` 或 `.htm` 文件，默认 `index.html`。

## 发布规则

### 单 HTML

- MCP：`publish_site` 只传 `html`（不要传 `files`）。
- 管理页 / 管理 API：上传一个 `.html` 或 `.htm` 文件。
- 服务忽略原文件名，固定存为 `index.html`；入口只能省略或为 `index.html`。

### 多文件 / ZIP

- MCP：`publish_site` 传 `files`，每项 `{ path, content, encoding? }`；`encoding` 默认 `utf8`，二进制资源用 `base64`（忽略空白，必须是合法的标准 base64，长度为 4 的倍数并允许末尾 `=` 填充）。不要同时传 `html`。
- 管理页 / 管理 API：上传 `.zip`，使用 `multipart/form-data` 的单个 `file` 字段，可选 `entry`、`message` 字段。
- ZIP 在内存中解压，不落盘。跳过目录项，拒绝加密项、重复路径和非法路径。
- ZIP **不会自动剥离顶层文件夹**；`index.html` 和资源必须位于压缩包根目录。例如 `site/index.html` 会导致 `ENTRY_NOT_FOUND`，请重新打包为根目录内容。
- 二进制资源在 MCP 中用 base64 传输；`files` 中的路径和大小由服务层统一校验。

### 版本、回滚与删除

- 同一 slug 每次发布递增版本号（首版为 1），新版本立即成为当前版本。
- 每个版本是不可变快照；不会单独删除某个 HTML 文件的历史，历史随站点保留。
- 回滚只把站点的当前版本指向旧版本，不创建新版本，也不删除任何版本记录。
- 只能删除整个站点（连同全部版本）；删除后公开 URL 与版本 URL 均返回 404，未被引用的 blob 会被 GC 清理。
- 当前版本与指定版本分别由 `/s/<slug>/` 与 `/v/<slug>/<version>/` 访问；回滚不影响旧版本 URL。

## MCP

端点：`http://localhost:8081/mcp`（`POST`，无状态，JSON 响应，无 CORS）。GET/DELETE `/mcp` 认证后返回 `405` 与 `Allow: POST`。

客户端配置示例（通用 Streamable HTTP MCP 配置）：

```json
{
  "mcpServers": {
    "static-html-hosting": {
      "type": "http",
      "url": "http://localhost:8081/mcp",
      "headers": {
        "Authorization": "Bearer <token>"
      }
    }
  }
}
```

用 `curl` 调用 `tools/list`：

```bash
TOKEN='<token>'
curl -fsS http://localhost:8081/mcp \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

工具列表（成功结果均为单个 text block，内容为 JSON）：

| 工具 | 参数 | 说明 |
|---|---|---|
| `publish_site` | `slug: string`；`files?: { path, content, encoding? }[]`；`html?: string`；`entry?: string`；`message?: string` | `files` 与 `html` 必须且只能提供一个。`encoding` 为 `utf8`（默认）或 `base64`。发布新版本并成为当前版本。 |
| `list_sites` | 无 | 返回 `{ "sites": SiteSummary[] }`。 |
| `list_versions` | `slug: string` | 返回 `VersionList`，版本按版本号倒序，当前版本标 `current: true`。 |
| `rollback_site` | `slug: string`；`version: number`（正整数） | 将当前版本指向指定旧版本，返回 `RollbackResult`。 |
| `delete_site` | `slug: string` | 永久删除站点及全部版本，返回 `{ "deleted": true, "slug": "<slug>" }`。 |

工具内业务错误返回 `isError: true` 与文本 `<CODE>: <message>`（例如 `INVALID_ENTRY: ...`），不会作为 JSON-RPC 传输错误抛出。未知异常返回 `INTERNAL: internal server error` 并写入日志。

## 管理 API 与浏览器管理页

管理页：`http://localhost:8081/admin/`。  
管理 API 全部要求 Bearer token；不使用 cookie、不启用 CORS，所有响应 `Cache-Control: no-store`。成功响应结构：`SiteSummary`、`VersionList`、`PublishResult`、`RollbackResult`。

| 方法与路径 | 输入 | 输出 |
|---|---|---|
| `POST /admin/api/sites/:slug/publish` | `multipart/form-data`，一个 `file` 字段（`.html` / `.htm` / `.zip`），可选 `entry`、`message` 字段 | `PublishResult` |
| `GET /admin/api/sites` | 无 | `{ "sites": SiteSummary[] }` |
| `GET /admin/api/sites/:slug/versions` | 无 | `VersionList` |
| `POST /admin/api/sites/:slug/rollback` | JSON `{ "version": number }` | `RollbackResult` |
| `DELETE /admin/api/sites/:slug` | 无 | `204` 无响应体 |

管理页包含 Token 连接、站点列表、发布表单、版本历史表（当前标记、版本链接、回滚按钮）与删除站点按钮；发布后展示公开 URL 与版本 URL。回滚和删除前会弹出确认框。管理页静态资源由控制端口从内存返回，带严格 CSP、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff` 和 `Cache-Control: no-store`。

错误体统一为：

```json
{ "error": { "code": "ERROR_CODE", "message": "message" } }
```

常见错误码与 HTTP 状态：`INVALID_INPUT`/`INVALID_SLUG`/`INVALID_PATH`/`INVALID_ENTRY`/`ENTRY_NOT_FOUND`/`EMPTY_VERSION`/`INVALID_ARCHIVE` → 400；`TOO_MANY_FILES`/`FILE_TOO_LARGE`/`VERSION_TOO_LARGE`/`PAYLOAD_TOO_LARGE` → 413；`SITE_NOT_FOUND`/`VERSION_NOT_FOUND` → 404；`UNAUTHORIZED` → 401；未知异常 → 500 `INTERNAL`。

## 配置

| 变量 | 默认 | 规则 |
|---|---|---|
| `HOST` | `0.0.0.0` | 公开与控制监听器共用。 |
| `PUBLIC_PORT` | `8080` | 1–65535 的整数；公开静态站点。 |
| `CONTROL_PORT` | `8081` | 1–65535 的整数；管理页、管理 API、MCP；必须与 `PUBLIC_PORT` 不同。 |
| `DATA_DIR` | `./data`（Docker 镜像内为 `/data`） | SQLite、blob、token 文件所在目录；启动时创建并确认可写。 |
| `PUBLIC_BASE_URL` | `http://localhost:${PUBLIC_PORT}` | 绝对 `http`/`https` origin，不含路径、查询、片段、用户名或密码；去掉末尾 `/`。只用于生成返回给用户的公开 URL，不参与路由。 |
| `HOSTING_TOKEN` | 未设置 | 非空可见 ASCII，不含空白；设置后不读写 token 文件，日志不打印值。 |

配置或数据目录初始化失败时进程以非零状态退出；启动先监听公开端口，再监听控制端口，任一监听失败会关闭已启动的监听器与数据库。`SIGTERM`/`SIGINT` 会关闭两个 Fastify 实例和 SQLite 后退出。

## 固定限制

不通过环境变量调整，避免资源边界随部署漂移。

| 限制 | 值 |
|---|---|
| 单版本文件数 | 200 |
| 单文件大小 | 10 MiB |
| 单版本总大小 | 25 MiB |
| 请求体上限（MCP JSON / 上传包） | 48 MiB / 25 MiB |
| `message` 字符数 | 500 |
| slug | `^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`，长度 1–63 |
| 文件路径 | 相对 POSIX 路径，单段 ≤255 字节，总长 ≤1024 字节；拒绝绝对路径、`..`、`.`、空段、反斜杠、控制字符 |
| 入口 | 根目录 `.html`/`.htm`，默认 `index.html`，必须存在于本次发布 |

## 数据卷与备份

所有持久化数据位于 `DATA_DIR`（Docker 内为 `/data`）：

- `hosting.db`（SQLite，WAL 模式；运行时伴随 `hosting.db-wal`、`hosting.db-shm`）
- `blobs/<前2位>/<sha256>`（按字节内容去重，跨站点共享）
- `token`（未使用 `HOSTING_TOKEN` 时保存生成的 token，权限 `0600`）
- `tmp/`（写入临时区，启动与 GC 时清理）

备份推荐先停止容器再复制整个 `/data` 卷：

```bash
docker compose stop html-hosting
docker run --rm -v html-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/html-hosting-data.tgz -C /data .
docker compose start html-hosting
```

若必须热备份 SQLite，需同时复制 `hosting.db`、`hosting.db-wal`、`hosting.db-shm` 与 `blobs/`，并确保复制期间没有写入；更推荐停容器后复制。

启动时会执行一次 GC：删除 `version_files` 未引用的 blob、空目录并清空 `tmp/`；删除站点提交后也会执行一次 GC。发布中途失败留下的孤儿 blob 由下次启动 GC 清理。

## 反向代理与 HTTPS

生产环境建议：

- 公开域名（如 `https://sites.example.com`）反向代理到 `127.0.0.1:8080`，并设置 `PUBLIC_BASE_URL=https://sites.example.com`。
- 控制域名（如 `https://admin.example.com`）反向代理到 `127.0.0.1:8081`，只允许可信来源访问；建议不要把 `8081` 暴露到公网。
- 管理 token 只能通过 TLS 传输；不要用明文 HTTP 在不可信网络发送 `Authorization: Bearer`。
- 公开站点响应不设置 CSP，用户 HTML 可以自由运行脚本；不要把管理页与不可信用户 HTML 放在同一源。本服务通过双端口隔离，反向代理也应保持两个域名/端口分离。

示例 Nginx 片段：

```nginx
server {
  listen 443 ssl;
  server_name sites.example.com;
  location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
  }
}

server {
  listen 443 ssl;
  server_name admin.example.com;
  location / {
    proxy_pass http://127.0.0.1:8081;
    proxy_set_header Host $host;
    proxy_set_header Authorization $http_authorization;
  }
}
```

`PUBLIC_BASE_URL` 只影响返回给管理页、MCP 与 API 的公开链接，不参与请求路由；请确保反向代理转发路径原样保留（尤其是 `/s/`、`/v/` 与编码后的路径段）。
