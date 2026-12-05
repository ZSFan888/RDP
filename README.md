# RDP

Cloudflare Pages 托管控制台，D1 保存设置和运行状态，GitHub Actions 启动 Windows runner，Tailscale 提供远程桌面网络。

> 下面说明如何部署和验证 Cloudflare Pages 控制台。GitHub 公布的 [Actions 附加产品条款](https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features#actions)一般不允许将 Actions 用作远程桌面或用来提供远程桌面服务。若你的使用场景经 GitHub 单独授权，按该授权的范围使用工作流；否则不要触发远程桌面工作流，正式使用应接入允许远程桌面的 Windows VM 服务。本项目仅在本地和模拟环境验证，未验证生产部署或真实远程连接。

## 通过 Cloudflare 仪表盘部署

部署不需要命令行、Cloudflare API Token、手填环境变量或 SQL。唯一需要在 Cloudflare 配置的应用资源是一个 D1 绑定。GitHub Token 与 Tailscale 密钥在部署后的 `/admin/` 配置。

**区分两个仓库：**Cloudflare 连接的是公开的 **RDP 源码仓库**；在 `/admin/` 手动导入并配置的是**私有工作流运行仓库**。两者可以使用不同的 GitHub 账号。

### 1. 创建 D1 数据库

1. 登录 [Cloudflare 仪表盘](https://dash.cloudflare.com/)，选定将部署 Pages 的 Cloudflare 账号。
2. 进入 **D1 SQL Database**（D1 SQL 数据库，可用仪表盘搜索查找），点击 **Create database**。
3. 输入数据库名，例如 `rdp-db`，确认创建。数据库名可自行决定；绑定名必须是 `DB`。
4. 新数据库保持空白。首次访问网站首页时，Pages Functions 会自动建表。

参考：[Cloudflare D1 入门](https://developers.cloudflare.com/d1/get-started/)。

### 2. 连接 GitHub，创建 Pages 项目

1. 在同一个 Cloudflare 账号打开 **Workers & Pages → Create application**。从页面底部选择 **Get started** 或 **Continue to Pages**，再选 **Import an existing Git repository**。不要选择创建 Worker 或通过仪表盘上传静态文件，本项目需要 Pages Functions。
2. 选择 **GitHub**。首次连接时按提示安装或授权 Cloudflare 的 GitHub 应用；如果选择仅授予部分仓库访问权限，勾选本项目的源码仓库。返回 Cloudflare 后，选中该仓库，点击 **Begin setup**。
3. 在构建表单中填写下列值，然后点击 **Save and Deploy**。

   | 仪表盘字段 | 填写值 |
   | --- | --- |
   | Project name（项目名） | `rdp`。如果名称已被占用，换一个即可 |
   | Production branch（生产分支） | `main` |
   | Framework preset（框架预设） | `None`（无） |
   | Build command（构建命令） | `npm run build` |
   | Build output directory（构建输出目录） | `public` |
   | Root directory（根目录） | 留空，默认使用仓库根目录 |
   | Environment variables（环境变量） | 不添加 |

4. 等待 **Deployments** 中的构建完成。构建命令会生成 Pages Functions 引用的工作流模板模块，所以即使选择了 `None`，也不能留空构建命令。默认使用 Pages 的 v3 构建系统；旧项目若仍在用旧版本，可以在 **Settings → Build → Build system version** 切换到 v3。

参考：[Pages Git 集成部署指南](https://developers.cloudflare.com/pages/get-started/git-integration/) · [Pages 构建环境](https://developers.cloudflare.com/pages/configuration/build-image/)。

### 3. 绑定 D1 并重新部署

1. 返回 **Workers & Pages**，打开刚创建的 Pages 项目，进入 **Settings → Bindings**，选择 **Production**（生产环境）。
2. 点击 **Add**，选择 **D1 database**。将 **Variable name** 填为大写 `DB`，数据库选择 `rdp-db`（或第 1 步选择的名称），保存。这里是 **Bindings**，不是 **Variables and Secrets**。
3. 切到 **Deployments**，对最新的生产部署选择 **Retry deployment**，等待新部署成功。也可以向 `main` 推送新提交，触发新的生产部署。仅保存绑定不会更新已存在的部署。
4. 预览分支如果要使用 D1，请在 **Preview** 环境单独绑定另一个测试数据库，不要让预览和生产共用账号与凭据。

参考：[Pages Functions 的 D1 绑定说明](https://developers.cloudflare.com/pages/functions/bindings/#d1-databases)。

### 4. 首次访问和初始化后台

1. 在 **Deployments** 找到生产站点的 `*.pages.dev` 地址，先打开首页 `/`。第一次访问会建立表，随后页面应出现「请先初始化后台」。若要使用自定义域名，先在 Pages 项目下的 **Custom domains → Set up a custom domain** 完成配置，再用最终 HTTPS 域名访问后台。
2. 打开 `/admin/`，设置后台密码。如果确实不需要密码，留空提交后再确认一次。**无密码模式下，任何能访问站点的人都能操作后台和首页。** 公开站点应在部署后立即初始化，建议设置密码。
3. 看到「添加私有运行仓库」和「后台访问」后，初始化即完成。刷新页面应保留设置；也可以访问 `/api/status`，检查 JSON 中的 `initialized` 是否为 `true`。使用同一个 D1 重新部署会保留已有配置。

参考：[Pages 自定义域名](https://developers.cloudflare.com/pages/configuration/custom-domains/)。

## 配置与使用

1. 在 `/admin/` 打开 GitHub 的 **Import a repository**，将公开主仓库 `https://github.com/ZSFan888/RDP` 复制到自己的账号。把复制出的仓库设为私有，确认 GitHub Actions 已启用；不要勾选重命名工作流所需的文件结构。
2. 在「添加私有运行仓库」里粘贴 `https://github.com/用户名/仓库名`，或分别填写仓库所有者、仓库名和 GitHub Token。粘贴地址会自动填入用户名和仓库名。Token 必须能访问该私有仓库并写入 Actions Secret、工作流文件；经典 PAT 需要 `repo` 和 `workflow` 权限。控制台会用该 Token 查询仓库所有权，写入 `.github/workflows/cloud-pc.yml` 和仓库 Secret，并加密保存 Token。每个仓库可以使用不同的账号与 Token。
3. 仓库配置成功后，如果要更换授权方式或 Token，可以在该仓库的设置表单中更新并保存。更新后端无需重新复制仓库。
4. 选择 Tailscale 授权方式。选「在浏览器中授权」时，在首页打开授权链接并登录目标 Tailscale 网络。如果网络开启设备审批，还要在 Tailscale 管理界面批准设备。选「使用设备授权密钥」时，填写 `tskey-auth-` 开头的设备密钥。后台将其写入仓库级 Actions Secret，密钥有效且已预授权时会直接连入。需要反复启动时，应使用可重复使用的密钥。
5. 回到首页点击「创建云电脑」。状态变为「可连接」后，复制 IP、用户名和密码，通过已连入同一 Tailscale 网络的设备连接远程桌面。Tailscale 的访问策略需要允许该连接。
6. 点击「关闭此电脑」可取消与该电脑绑定的 Actions 运行。工作流结束后，连接信息会从控制台移除。runner 是临时环境，文件和安装的软件不会保留到下一次运行。

经典 PAT 需要 `repo` 和 `workflow` 权限。也可以使用限定到目标私有仓库的细粒度 PAT，授予 Metadata 只读、Actions、Contents、Workflows 和 Secrets 的写入权限。由于用户会手动导入私有仓库，不需要授予创建仓库的 Administration 权限。组织仓库可能另有审批或 SSO 要求。

授权链接、连接信息通过 GitHub Actions 的 OIDC 身份验证后回传。前端在页面可见时自动刷新，授权结束后切回页面即可。工作流模板使用 `windows-latest` 和 Tailscale 当前稳定版，并将 job 超时设置为 360 分钟。

后台密码采用带随机盐的哈希。GitHub Token 和临时连接信息用 AES-GCM 加密保存在 D1，并且不会写入工作流日志。由于应用无需手动配置密钥，应用加密密钥也保存在同一个 D1 中，因此需要保护 D1 管理和备份权限。配置了后台密码后，首页的电脑信息和操作也需要该登录会话。

## 常见问题

| 现象 | 要检查的地方 |
| --- | --- |
| Cloudflare 列表找不到源码仓库 | 确认 GitHub 应用能访问 RDP 主仓库，且源码已经推送到 `main`；如果仓库属于组织，确认组织允许安装。 |
| 构建找不到 `runner-template.generated.js` | 检查构建命令是否为 `npm run build`，项目根是否包含 `package.json` 和 `functions/`。生成文件不需要提交。 |
| 首页提示请绑定 `DB` 或返回 `503` | 检查 D1 绑定名称、Production 环境和数据库是否正确，保存后重新部署，再访问生产地址。 |
| 绑定数据库后看起来像新安装 | 检查是否访问了预览地址，或是否换成了另一个 D1。不要删除旧库来排查。 |
| GitHub 返回 `403` 或 `404` | 检查仓库所有者、仓库名和 Token。确认 Token 能访问目标私有仓库、写入工作流与 Secret；组织账号还要检查 SSO 和仓库规则。 |
| 仓库验证返回 `401` | 重新确认 Token 属于 GitHub.com，已启用、未过期并拥有目标私有仓库的访问权限。不得在聊天中发送 Token。 |
| 仓库验证返回 `403` | 检查 Token 权限、组织 SSO、Actions 写入权限和组织访问策略。 |
| 仓库验证返回 `502` | `GitHub API 请求失败` 表示 Pages 发起的请求没有正常完成。若旧部署显示 `TypeError`，请更新到支持旧兼容日期的版本。`GitHub API 返回重定向` 时，检查仓库是否已迁移或改名。 |
| 运行仓库还没有 `.github/workflows/cloud-pc.yml` | 主仓库保存的是模板 `runner/cloud-pc.yml`。首次在后台成功配置目标私有仓库后，控制台会把可运行的工作流写入该仓库。 |
| 添加账号提示无法写入 D1 | 检查 Pages 项目 **Settings → Bindings → Production** 的 `DB` 是否为有效 D1 数据库，然后重新部署。 |
| 已配置仓库没有出现在首页 | 确认仓库状态显示「工作流已配置」，且首页和后台使用同一个生产 HTTPS 域名。更换域名后，在新域名的后台重新保存仓库。 |
| 回传状态没有更新 | 确认正在使用工作流记录里的同一个 HTTPS 域名，且 `/api/runner/…` 不会被登录页、验证码或跳转规则拦截。 |

## 本地预览

```sh
npm ci
npm run check
npm run dev
```

本地预览使用 Wrangler 的本地 D1，可验证初始化、登录和页面。运行 GitHub 工作流需要可从 GitHub runner 访问的 HTTPS 地址。
