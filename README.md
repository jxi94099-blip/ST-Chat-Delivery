# 聊天记录投递 0.1.0

从酒馆魔法棒打开「聊天记录投递」。单聊显示当前角色的存档，群聊显示当前群的存档。每份存档首次手动投递时在 Discord 论坛建帖，后续投递回复原帖。

## 安装

在酒馆打开「扩展 → 安装扩展」，粘贴以下 Git 地址。

```text
https://github.com/jxi94099-blip/ST-Chat-Delivery
```

刷新酒馆，从魔法棒打开「聊天记录投递」，在「Discord 连接」里粘贴目标论坛频道的 Webhook。选择发送方式后保存。

手动安装可以从 [发布页](https://github.com/jxi94099-blip/ST-Chat-Delivery/releases/latest) 下载 `chat-delivery` ZIP，把包内的 `chat-delivery` 文件夹放进第三方扩展目录。SillyTavern 的全局目录为 `public/scripts/extensions/third-party/`。

### VPS 服务端 · Luker 用链接安装

1. 用管理员账号打开「账户 → 管理员面板（用户管理） → 服务端插件」。
2. 在「Git 仓库地址」粘贴下面的链接，点「安装」。前端和 VPS 服务端使用同一个链接，分别从各自的安装入口安装。

```text
https://github.com/jxi94099-blip/ST-Chat-Delivery
```

3. 确认 `config.yaml` 中已设置 `enableServerPlugins: true`，然后重启 Luker 后端。Docker 部署时重启对应容器。
4. 刷新酒馆，在「聊天记录投递 → Discord 连接」选「VPS 转发」并保存。已通过 Git 安装的用户，可以在「服务端插件」列表点原条目的「更新」，然后重启后端。

可在已登录的酒馆打开 `/api/plugins/chat-delivery/health`，用返回的版本号和 `queue: true` 核对服务端是否加载成功。

### VPS 服务端 · 原版 SillyTavern

在酒馆根目录通过官方插件管理器安装，然后按上面的步骤启用服务端插件并重启。

```sh
node plugins.js install https://github.com/jxi94099-blip/ST-Chat-Delivery.git
```

手动安装也可以将发布包内的 `chat-delivery` 文件夹放进 `plugins/`。如果已有 ZIP 安装的旧目录并准备改用 Git 安装，请先备份其中的 `server/data/`，将旧目录移出插件目录，再把队列数据复制到 Git 安装的新目录。然后重启后端。

## 手动和批量投递

1. 勾选一份或多份存档。楼层留空表示全文，填写 `1,3,10-20` 或 `10-末` 表示选段。第一条存档消息算第 1 楼。
2. 选择 TXT 或 HTML。正文按小说章节排版，HTML 自带目录。可筛选 User 或角色、隐藏标签块，也可把 User 正文并到选中范围内紧跟在后面的角色章节。范围末尾没有后续角色章节的 User 正文会单独成章。
3. 若需要日后导回酒馆，勾选「同时附上完整酒馆存档（JSONL）」。JSONL 包含整份原始记录及其元数据，正文的楼层和标签筛选只影响 TXT／HTML。
4. 生成预览、检查附件，再点「投递到 Discord」。可以在存档列表里查看每份结果和打开原帖。

## 自动续更和回执

- 首次手动发送成功后，勾选一份已投递的存档，保存它的续更阈值。扩展会保存当时的正文格式、筛选以及 JSONL 附件选项。
- 自动续更在酒馆打开该存档时核对已保存的新增楼层。已确认发送的区间会跳过，先前手动跳过的中间楼层仍可补上。VPS 已经接收的任务可以在关闭酒馆页面后继续，由下次打开的酒馆页面取回执。
- 如果回执丢失，请先打开 Discord 论坛核对，再选择「确认已发送」或「确认未发送」。确认已建帖时可以粘贴帖子链接。如果存档删除楼层、改稿导致位置变化，请预览并手动发送需要重新记录的范围。
- Webhook 和发送方式保存在当前浏览器，已确认的投递记录和续更规则通过酒馆账号设置保存。VPS 任务以当前酒馆账号隔离，进入发送后清除队列文件中的正文和 Webhook，仅保存任务状态及回执。

## 本地检查

在扩展目录运行 `npm test`。测试通过模拟 Discord 请求和酒馆路由验证建帖、续帖和 VPS 队列。
