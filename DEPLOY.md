# 部署成永久网站（Render 免费版）

Render 免费版会提供一个固定的 `https://xxx.onrender.com` 网址，不需要买服务器。缺点是闲置约 15 分钟会休眠，第一次重新打开需要等约 30–60 秒唤醒；之后对局期间保持在线。

## 方式一：自己动手（约 5 分钟，不需要给任何人密钥）

1. 在 GitHub 新建一个 **Public** 仓库，例如 `teacher-autochess`，不要勾选添加 README。
2. 把本项目这些文件上传到仓库根目录（在 GitHub 仓库页点 **Add file → Upload files**，直接拖入即可）：
   - `server.js`、`engine.js`、`game.js`、`index.html`、`style.css`
   - `manifest.webmanifest`、`sw.js`、`icons/` 整个文件夹（PWA 安装到桌面用，缺了只会失去安装功能）
   - `package.json`、`render.yaml`、`Dockerfile`、`README.md`
   - `tests/` 文件夹可传可不传，不影响运行
3. 打开 <https://render.com>，用 GitHub 账号登录，点 **New + → Web Service → Public Git repository**，填入你的仓库地址（`https://github.com/你的用户名/teacher-autochess`）。
4. 按下面填写：
   - Name：`teacher-autochess`
   - Region：`Singapore`
   - Branch：`main`
   - Runtime：`Node`
   - Build Command：`npm install --omit=dev`
   - Start Command：`node server.js`
   - Instance Type：`Free`
   - Environment Variable（可选，一般不用填）：`NODE_VERSION=22.12.0`
   - Health Check Path：`/health`
5. 点 **Create Web Service**，等 1–2 分钟构建完成，页面顶部会出现 `https://teacher-autochess-xxxx.onrender.com`，这就是永久固定网址。
6. 第一次打开如果出现 502/503/转圈，先等 30–60 秒再刷新；之后把网址发给朋友，通过房间号联机。
7. 安装到桌面：Chrome / Edge 打开网址后点首页「安装到桌面」或地址栏安装图标；iPhone / iPad 用 Safari 点分享 → 添加到主屏幕。安装后从桌面图标打开，不需要下载任何脚本或软件包。

以后改游戏：把更新后的文件重新上传到 GitHub，Render 会自动重新部署。

## 方式二：让助手通过 API 自动部署

前提：你已经在 GitHub 建好一个空的 Public 仓库，并在 Render 账号设置里创建了 API Key。把下面信息发给助手：

- GitHub 仓库地址（例如 `https://github.com/你的用户名/teacher-autochess`）
- 一个只对这个仓库有 **Contents 读写** 权限的 GitHub Token（Fine-grained token 即可）
- Render API Key（<https://dashboard.render.com/settings#api-keys>）

助手会用 API 上传文件、创建服务并验证 `/health` 和游戏页面，完成后你可以在 GitHub/Render 后台撤销这些 Token。

> 安全提醒：不要发送 GitHub/Render 的登录密码，只发用途受限、可随时撤销的 Token；最推荐的方式一是完全不需要交出密钥。

## 免费版注意事项

- 服务闲置约 15 分钟会休眠；玩家约好开黑前先打开一次网址唤醒，或者提前 1 分钟打开。
- 房间保存在服务器内存里，Render 休眠/重启后房间会消失，重新创建即可。
- 免费版同一时间只能跑一个实例，正好适合双人房间。
- 想彻底不休眠可以升级 Render 付费实例，或换成国内云服务器（延迟更低）。
