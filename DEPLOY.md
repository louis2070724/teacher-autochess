# 部署成固定 HTTPS 网站（Railway 免费试用 / 免费计划）

本项目的推荐部署方式是 **GitHub + Railway**：不需要买服务器，也不用下载软件，得到固定 `https://xxx.up.railway.app` 网址后，两人都打开同一网址、用 4 位房间号联机。

> 说明：Render 新账号目前经常要求在 Deploy 前绑定银行卡（会做 1 美元临时验证）；Railway 免费试用不需要银行卡，但试用为 30 天或 5 美元额度，到期后需要手动切到 Free 计划。

## 一、把代码放进 GitHub

1. 在 GitHub 新建一个 **Public** 仓库，例如 `teacher-autochess`。
2. 仓库页点 **Add file → Upload files**，把项目根目录这些文件/文件夹拖进去并提交：
   - `server.js`、`engine.js`、`game.js`、`index.html`、`style.css`
   - `manifest.webmanifest`、`sw.js`、`icons/` 整个文件夹（PWA 安装到桌面用）
   - `package.json`、`README.md`、`DEPLOY.md`、`render.yaml`、`Dockerfile`、`.dockerignore`
   - `tests/` 可传可不传，不影响运行
3. 提交后刷新 GitHub，确认 `server.js`、`Dockerfile` 等都在仓库根目录。

## 二、Railway 部署

1. 打开 <https://railway.com/new>，用 GitHub 账号登录。
2. 点 **Deploy from GitHub repo**（或把 GitHub 仓库授权给 Railway），选择 `teacher-autochess` 仓库。如果 Railway 看不到仓库，按页面提示安装/授权 **Railway GitHub App**。
3. 选择仓库的 `main` 分支后创建服务。项目自带 `Dockerfile`，Railway 会自动识别并构建。
4. 在服务页打开 **Variables**，添加变量：`PORT = 8787`（让应用监听 8787，和下面生成的域名端口一致）。
5. 打开 **Settings → Networking → Public Networking**，点 **Generate Domain**。如果页面要求填写端口/Port，填 `8787`，生成 `https://xxx.up.railway.app` 地址。
6. 等待部署完成（Deployments 显示绿色成功），打开生成的网址；能打开首页并且首页显示「服务器已连接」即部署成功。
7. 安装到桌面：Chrome / Edge 打开网址后点首页「安装到桌面」或地址栏安装图标；iPhone / iPad 用 Safari 点分享 → 添加到主屏幕。

以后改游戏：把更新的文件重新上传/提交到 GitHub，Railway 会自动重新部署。发布新版本时请把这次改过的文件一起上传；如果浏览器还显示旧界面，刷新一次或重新打开网址即可拿到新版（Service Worker 缓存版本已更新）。

## 三、Railway 费用与休眠

- 新账号默认进入 **Trial**：30 天或 $5 额度，**不需要绑定银行卡**，期间可以部署。
- 试用到期或额度用完后，已部署的服务会暂停；此时不要点「Upgrade to Hobby」，而是在账号的 **Plans / Usage** 页面选择 **Free** 计划，再重新部署/恢复服务。Free 计划不需要银行卡，每月有 $5 额度，但服务闲置约 5–10 分钟会休眠，下一位玩家打开网址时自动唤醒，第一次可能要等几秒到几十秒。
- 房间保存在服务器内存里，重启/休眠后房间会消失，重新创建即可。
- 如果想一直不休眠，再考虑付费实例或国内云服务器。

## 备用方案：Render

Render 免费版逻辑相同，但新账号目前普遍要求在 Deploy 前绑定银行卡（1 美元临时验证，不是消费）。如果 Railway 不可用再考虑它：

1. 打开 <https://render.com>，用 GitHub 账号登录，点 **New + → Web Service** 选择 `teacher-autochess` 仓库。
2. Runtime 让 Render 自动识别 Docker/Node；Name 填 `teacher-autochess`，Region 选 `Singapore`，Branch 选 `main`，Instance Type 选 `Free`。
3. 如果使用 Node 环境：Build Command 填 `npm install --omit=dev`，Start Command 填 `node server.js`，健康检查路径 `/health`。
4. 保存后等待构建，得到 `https://teacher-autochess-xxxx.onrender.com` 网址；免费实例闲置约 15 分钟休眠，重新打开需 30–60 秒唤醒。

## 安全提醒

- 整个过程只需要把代码上传到自己的 GitHub、在 Railway 网页上点部署；**不要把 GitHub 或 Railway 的账号密码发给别人**。
- 不需要、也不推荐把 Token 写进仓库。若已把 Token 发给任何人，请立刻在对应平台撤销并重新生成。
- 房间号只是 4 位大写字母，两个玩家输入同一个号码即可进入同一局；不要公开传播自己的房间链接。
