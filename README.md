# 静态 HTML 托管与版本发布服务

单进程 Node/TypeScript 服务，用 slug 托管多个静态站点，并为每个站点保留不可变的发布版本历史。单 HTML 是一个只含 `index.html` 的站点；多 HTML 与资源是同一站点的多文件快照。每次发布产生一个版本，可回滚到任意旧版本，后续发布继续递增版本号。

所有路由合并到**一个端口**（默认 `8081`）：

- `/`：公开站点主页（站点名称 + 发布时间，按发布时间倒序）
- `/s/<slug>/`：当前版本公开页面（无需认证）
- `/v/<slug>/<version>/`：指定版本公开页面（无需认证）
- `/admin/`：管理页（未登录显示 Token 登录页，登录后可发布、回滚与删除）
- `/admin/api/...`：管理 API（Bearer Token，服务端校验）
- `/mcp`：MCP 端点（Bearer Token）
- `/healthz`：健康检查

SQLite 元数据与按内容去重的文件 blob 全部保存在 `/data` 卷内。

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

- 公开主页：<http://localhost:8081/>
- 管理页：<http://localhost:8081/admin/>
- MCP：`http://localhost:8081/mcp`，请求头 `Authorization: Bearer <token>`
- 公开站点：`http://localhost:8081/s/<slug>/`

### docker run

```bash
docker volume create html-hosting-data
docker run -d --name html-hosting \
  -p 8081:8081 \
  -v html-hosting-data:/data \
  -e PUBLIC_BASE_URL=http://localhost:8081 \
  --restart unless-stopped \
  static-html-hosting
```

自行构建镜像：

```bash
docker build -t static-html-hosting .
docker logs html-hosting | grep 'MCP/admin token:' | tail -1
```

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

服务不提供任何返回 token 的 HTTP 端点。比较 token 时对双方做 SHA-256 后使用恒定时间比较。

管理页打开时先显示登录页（不展示任何站点数据）：未登录或缓存失效时停留在登录页，只有填写正确 token 并通过服务端校验（`GET /admin/api/auth`）后才进入管理界面；管理 API 在服务端统一校验 Bearer token，未携带或错误直接返回 `401`，不只是前端隐藏页面。登录态缓存在当前标签页的 `sessionStorage` 中：刷新页面会自动重新校验并进入，关闭标签页后缓存消失；选择 `sessionStorage` 而不是 `localStorage` 是因为它按标签页隔离，同一源下用户发布的 HTML 在新标签页中读不到管理 token。不使用 cookie 或 URL 保存 token。管理页顶部有明确的“退出登录”按钮，点击后清除缓存并返回登录页；任何请求收到 `401` 时会自动清除缓存、回到登录页并提示重新输入。token 错误时登录表单给出清晰提示。

> 安全提示：单端口模式下，用户发布的 HTML 与管理页处于同一源。`sessionStorage` 按标签页隔离，公开站点链接都以 `target="_blank" rel="noopener noreferrer"` 在新标签页打开，因此新标签页中的用户脚本读不到管理标签页的 token；但仍不要把不可信用户 HTML 和管理页放在同一可信边界内。生产环境建议用反向代理把公开域名（如 `sites.example.com`）与管理域名（如 `admin.example.com`）指向同一个 `8081` 上游，使两者成为不同浏览器源（见“反向代理与 HTTPS”）。

## 站点名称与自动 slug

- 每个站点有显示名称 `name`（必填，去除首尾空白后 1–100 字符，不允许控制字符）和内部 `slug`。
- 管理页只需填写“站点名称”，slug 自动生成：取名称中的 ASCII 字母数字转小写、非字母数字折叠为 `-`；不含可用 ASCII 字符的名称（如纯中文）回退为 `site`；冲突时追加 `-2`、`-3` 等。生成后的 slug 仍满足 `^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`。
- 站点列表、公开主页以站点名称为主；slug 作为次要信息显示在管理页。
- 已有站点发布新版本时沿用原 slug；如果传入新的 `name` 会同时更新站点名称，公开 URL 不变。
- MCP 与 API 仍可显式传入 `slug` 以定位已有站点；省略时按名称自动生成。

## 公开访问与 URL

| 用途 | URL |
|---|---|
| 公开站点主页 | `${PUBLIC_BASE_URL}/` |
| 当前版本 | `${PUBLIC_BASE_URL}/s/<slug>/` |
| 指定版本 | `${PUBLIC_BASE_URL}/v/<slug>/<version>/` |
| 健康检查 | `${PUBLIC_BASE_URL}/healthz` |

公开主页：

- 固定两列：`站点名称`、`发布时间`。
- 不分页，全部站点按发布时间倒序排列（最新发布在最前）。
- 发布时间取站点最新一次发布的时间（`MAX(versions.created_at)`）；回滚只切换当前版本，不改变发布时间，因此不会打乱排序。
- 点击站点名称在新标签页打开 `/s/<slug>/`（`target="_blank" rel="noopener noreferrer"`）。
- 站点名称做 HTML 转义；无站点时显示“暂无站点”。
- 响应 `Cache-Control: no-cache`。

站点内容：

- 当前站点路径返回 `Cache-Control: no-cache`；版本路径返回 `Cache-Control: public, max-age=31536000, immutable`。
- 响应带 `ETag: "<blob sha256>"`，支持 `If-None-Match` 返回 `304`，`HEAD` 返回相同头、无响应体。
- 根路径或目录路径映射到版本的入口文件（默认 `index.html`），其余按清单中的精确路径查找；不列目录、不拼接用户路径访问文件系统。
- 不重写 HTML、不注入 `<base>`、不设置 CSP、不启用 CORS。请使用相对链接（如 `./assets/app.css`）或带站点前缀的绝对链接（如 `/s/my-site/assets/app.css`）。根绝对路径（如 `/app.css`）不在站点前缀下，会 404。
- 指定版本路径下，相对链接会自然解析到该版本，适合固定版本展示。
- 入口必须是版本根目录下的 `.html` 或 `.htm` 文件，默认 `index.html`。

## 发布规则

### 单 HTML

- 管理页 / 管理 API：上传一个 `.html` 或 `.htm` 文件，并填写站点名称。
- MCP：`publish_site` 只传 `html`（不要传 `files`），并传 `name`。
- 服务忽略原文件名，固定存为 `index.html`；入口只能省略或为 `index.html`。

### 多文件 / ZIP

- MCP：`publish_site` 传 `files`，每项 `{ path, content, encoding? }`；`encoding` 默认 `utf8`，二进制资源用 `base64`（忽略空白，必须是合法的标准 base64，长度为 4 的倍数并允许末尾 `=` 填充）。不要同时传 `html`。
- 管理页 / 管理 API：上传 `.zip`，使用 `multipart/form-data` 的单个 `file` 字段，可选 `name`、`entry`、`message` 字段。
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
| `publish_site` | `name?: string`；`slug?: string`；`files?: { path, content, encoding? }[]`；`html?: string`；`entry?: string`；`message?: string` | `files` 与 `html` 必须且只能提供一个。新建站点必须提供 `name`；`slug` 省略时按名称匹配已有站点（同名发布新版本），否则自动生成 slug 创建新站点；传入已有 `slug` 则发布下一版本。`encoding` 为 `utf8`（默认）或 `base64`。 |
| `list_sites` | 无 | 返回 `{ "sites": SiteSummary[] }`，含 `name`、`slug`、`publishedAt` 等。 |
| `list_versions` | `slug: string` | 返回 `VersionList`（含站点 `name`），版本按版本号倒序，当前版本标 `current: true`。 |
| `rollback_site` | `slug: string`；`version: number`（正整数） | 将当前版本指向指定旧版本，返回 `RollbackResult`。 |
| `delete_site` | `slug: string` | 永久删除站点及全部版本，返回 `{ "deleted": true, "slug": "<slug>" }`。 |

工具内业务错误返回 `isError: true` 与文本 `<CODE>: <message>`（例如 `INVALID_ENTRY: ...`），不会作为 JSON-RPC 传输错误抛出。未知异常返回 `INTERNAL: internal server error` 并写入日志。

## 管理 API 与浏览器管理页

管理页：`http://localhost:8081/admin/`。  
管理 API 全部要求 Bearer token；不使用 cookie、不启用 CORS，所有响应 `Cache-Control: no-store`。

| 方法与路径 | 输入 | 输出 |
|---|---|---|
| `GET /admin/api/auth` | 无（需 Bearer token） | `{ "authenticated": true }`；用于登录页校验 token，无 token 或 token 错误返回 `401 UNAUTHORIZED` |
| `POST /admin/api/sites/publish` | `multipart/form-data`：`file`（`.html` / `.htm` / `.zip`），必填 `name`，可选 `entry`、`message`；同名已有站点发布新版本，否则自动生成 slug 创建新站点 | `PublishResult` |
| `POST /admin/api/sites/:slug/publish` | 同上；`name` 可选（已有站点省略时保留原名；新 slug 省略时返回 `INVALID_INPUT`） | `PublishResult` |
| `GET /admin/api/sites` | 无 | `{ "sites": SiteSummary[] }` |
| `GET /admin/api/sites/:slug/versions` | 无 | `VersionList` |
| `POST /admin/api/sites/:slug/rollback` | JSON `{ "version": number }` | `RollbackResult` |
| `DELETE /admin/api/sites/:slug` | 无 | `204` 无响应体 |

`SiteSummary` 字段：`name`、`slug`、`currentVersion`、`entry`、`publishedAt`（最新发布时间）、`updatedAt`、`url`、`versionUrl`。  
`PublishResult` 字段：`name`、`slug`、`version`、`entry`、`url`、`versionUrl`、`createdAt`、`fileCount`、`totalBytes`、`message`。

管理页包含独立的 Token 登录页（校验通过后进入管理界面，`sessionStorage` 缓存，刷新自动重连，顶部提供“退出登录”）、站点列表（名称为主、slug 为辅）、发布表单（只填站点名称，slug 自动生成；同名已有站点发布新版本，选中站点后也可直接发布新版本，或点“新建站点”）、版本历史表（当前标记、版本链接、回滚按钮）与删除站点按钮；发布后展示公开 URL 与版本 URL 及复制按钮。界面提供加载态、空状态、错误提示与 toast 反馈，窄屏下表格切换为卡片布局。回滚和删除前会弹出确认框。管理页静态资源由服务从内存返回，带严格 CSP、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff` 和 `Cache-Control: no-store`。

错误体统一为：

```json
{ "error": { "code": "ERROR_CODE", "message": "message" } }
```

常见错误码与 HTTP 状态：`INVALID_INPUT`/`INVALID_SLUG`/`INVALID_PATH`/`INVALID_ENTRY`/`ENTRY_NOT_FOUND`/`EMPTY_VERSION`/`INVALID_ARCHIVE` → 400；`TOO_MANY_FILES`/`FILE_TOO_LARGE`/`VERSION_TOO_LARGE`/`PAYLOAD_TOO_LARGE` → 413；`SITE_NOT_FOUND`/`VERSION_NOT_FOUND` → 404；`UNAUTHORIZED` → 401；未知异常 → 500 `INTERNAL`。

## 配置

| 变量 | 默认 | 规则 |
|---|---|---|
| `HOST` | `0.0.0.0` | 单一监听器绑定地址。 |
| `PORT` | `8081` | 1–65535 的整数；公开主页、站点、管理页、管理 API、MCP 与健康检查共用。 |
| `DATA_DIR` | `./data`（Docker 镜像内为 `/data`） | SQLite、blob、token 文件所在目录；启动时创建并确认可写。 |
| `PUBLIC_BASE_URL` | `http://localhost:${PORT}` | 绝对 `http`/`https` origin，不含路径、查询、片段、用户名或密码；去掉末尾 `/`。只用于生成返回给用户的公开 URL，不参与路由。 |
| `HOSTING_TOKEN` | 未设置 | 非空可见 ASCII，不含空白；设置后不读写 token 文件，日志不打印值。 |

配置或数据目录初始化失败时进程以非零状态退出；监听失败会关闭数据库后退出。`SIGTERM`/`SIGINT` 会关闭 Fastify 实例和 SQLite 后退出。

旧版本（`user_version = 1`）的 SQLite 数据库启动时自动迁移：为 `sites` 表增加 `name` 列并用 `slug` 回填，已有站点 URL 不变。

## 固定限制

不通过环境变量调整，避免资源边界随部署漂移。

| 限制 | 值 |
|---|---|
| 单版本文件数 | 200 |
| 单文件大小 | 10 MiB |
| 单版本总大小 | 25 MiB |
| 请求体上限（MCP JSON / 上传包） | 48 MiB / 25 MiB |
| `message` 字符数 | 500 |
| 站点名称 | 去除首尾空白后 1–100 字符，不含控制字符 |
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

- 用 HTTPS 反向代理到 `127.0.0.1:8081`，只暴露代理端口，不直接暴露 `8081`。
- 建议把公开站点与管理/MCP 分成两个域名（同一上游 `8081`）：例如 `sites.example.com` 服务公开主页与站点，`admin.example.com` 服务 `/admin/` 与 `/mcp`。这样管理页与用户 HTML 处于不同浏览器源，进一步隔离管理 token。若只有一个域名，至少保证管理页只在可信网络使用。
- 设置 `PUBLIC_BASE_URL=https://sites.example.com`；管理页的 API 请求使用同源相对路径，因此从 `admin.example.com` 访问时自动指向管理域名。
- 管理 token 只能通过 TLS 传输；不要用明文 HTTP 在不可信网络发送 `Authorization: Bearer`。
- 公开站点响应不设置 CSP，用户 HTML 可以自由运行脚本。

示例 Nginx 片段：

```nginx
# 公开主页与站点
server {
  listen 443 ssl;
  server_name sites.example.com;
  location / {
    proxy_pass http://127.0.0.1:8081;
    proxy_set_header Host $host;
  }
  location /admin/ { return 404; }
  location = /admin { return 404; }
  location = /mcp { return 404; }
}

# 管理页与管理 API（可与公开域名指向同一个 8081 上游）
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

`PUBLIC_BASE_URL` 只影响返回给管理页、MCP 与 API 的公开链接，不参与请求路由；请确保反向代理转发路径原样保留（尤其是 `/s/`、`/v/` 与编码后的路径段）。如果只用一个域名，请删除公开 server 中对 `/admin`、`/mcp` 的拦截，并注意上述同源风险。
