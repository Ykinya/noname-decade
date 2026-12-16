# 无名杀 · 十周年UI · Docker 版

把 [无名杀](https://github.com/libnoname/noname)（客户端 + 联机服务端）和 [十周年UI](https://github.com/zziyoo/decadeUI) 整合进一个镜像，一个端口就能玩单机和联机。GitHub Actions 每天检查两个上游仓库，有新版本会自动测试、构建并发布。

## 使用

```bash
docker run -d --name noname --restart unless-stopped -p 8080:8080 -v noname-data:/data ghcr.io/你的GitHub用户名/noname-decade:latest
```

用 Chrome 内核的浏览器打开 `http://服务器地址:8080`（上游不支持 Firefox）。

**联机**：在模式选择界面点「联机」，地址已自动填好，直接点「连接」，然后创建房间或点击已有房间。首次连接会询问是否信任服务器：联机时房主的代码会在你的浏览器里运行，和陌生人玩建议选「取消」，会启用隔离沙盒。

升级：`docker pull` 后重建容器。玩家的设置保存在各自的浏览器里。

| 标签 | 含义 |
| --- | --- |
| `latest` | 最新版 |
| `1.11.6.2` | 指定无名杀版本 |
| `1.11.6.2-ui1.5.2` | 指定无名杀和十周年UI 版本 |

## 配置

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `8080` | 监听端口 |
| `FS_WRITE` | `0` | 设为 `1` 后可以在游戏里导入扩展，文件保存到 `/data` |

> **不要在公网开启 `FS_WRITE`。** 开启后任何能打开网页的人都能上传文件，这些文件会在所有玩家的浏览器里运行。

也可以不开写入，直接把扩展放到数据卷的 `extension/扩展名/` 下，再访问 `http://地址:8080/?importExtensionName=扩展名` 启用。

放在反向代理后面时需要支持 WebSocket。Caddy 默认支持；nginx 需要：

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $http_host;
    proxy_read_timeout 1h;
}
```

服务端不写访问日志，也不记录玩家 IP。

## 自动构建

`.github/workflows/build.yml` 每天北京时间 03:23 运行：

1. 查询两个上游的最新正式发布，写入 `versions.json`（含 sha256）。
2. 版本没变且镜像已发布，就直接结束。
3. 构建镜像，启动容器，跑接口测试，再用真实浏览器打一局单机和一局双人联机。
4. 全部通过才发布 amd64 / arm64 镜像，并提交新的 `versions.json`。

新版无名杀和十周年UI 不兼容时测试会失败，`latest` 保持在上一个可用版本，第二天自动重试。

镜像发布在 ghcr.io。新建的镜像包默认私有，需要在 GitHub 的包设置里改成公开，别人才能免登录拉取。想同时发布到 Docker Hub，运行下面的脚本时加 `--dockerhub`。

首次配置（创建仓库、上传代码）：

```bash
npm ci
node scripts/setup-github.mjs
```

## 本地开发

```bash
npm ci
node scripts/assemble.mjs --flat   # 下载约 1.3 GB
node dist/server.mjs
node test/smoke.mjs http://localhost:8080
node test/browser.mjs http://localhost:8080
```

## 对上游的改动

上游代码原样使用，只在组装时做这几处调整：

- 默认启用十周年UI 及其推荐布局，首次打开显示模式选择，默认不询问邀请链接。
- 联机地址默认为当前网站，加载超时提示从 10 秒放宽到 120 秒。
- 修复十周年UI 下新手向导按钮不可见、新玩家卡在第一局的问题。
- 即时编译 worker 只在 localhost 启用（上游本来也只对 localhost 生效，但其他地址会弹窗报错）。
- 联机服务与网页共用端口，异常数据不再导致服务退出，不按 IP 封禁。

## 许可

GPL-3.0，与两个上游一致。请勿商用。
