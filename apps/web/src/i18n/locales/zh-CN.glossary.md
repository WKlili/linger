# Simplified Chinese (zh-CN) Glossary

The terms and style `zh-CN.json` follows. Check a new translation against this
file, and add a term here the first time it needs a decision.

## Stay in English

Product names and the concepts people see in commands, logs and documentation
keep their English form, so the interface matches what a Human types and reads
elsewhere.

| Term                                 | Note                                               |
| ------------------------------------ | -------------------------------------------------- |
| Linger, TeamHub                      | Product names.                                     |
| Agent, Room, Runtime, Skill, Routine | Product concepts.                                  |
| Another Me, Wiki                     | Feature names.                                     |
| CLI, PowerShell, npm, Node.js        | Tools.                                             |
| Claude Code, Codex, Pi, Antigravity  | App names.                                         |
| API, URL, BYOK, PDF, Markdown        | Abbreviations and formats.                         |
| PR                                   | Pull request.                                      |
| Base URL, tokens, Dense, MoE         | Model terms people meet in provider documentation. |
| Local Computer                       | Only when it names the background program.         |
| Read All, Write All                  | Permission names in Composio's dashboard.          |
| Lark, lark-cli                       | Names in the Lark and Feishu developer tools.      |
| Issue                                | Linear's word for a work item.                     |

## Translated

| English                       | Chinese                    | Note                                              |
| ----------------------------- | -------------------------- | ------------------------------------------------- |
| Computer                      | 电脑                       | The machine an Agent runs on.                     |
| Local Computer (a machine)    | 本地电脑                   | The field or the machine, not the program.        |
| Model                         | 模型                       |                                                   |
| Task                          | 任务                       |                                                   |
| Messages                      | 消息                       |                                                   |
| Chat                          | 对话                       |                                                   |
| New Agent                     | 新 Agent                   | Default name of a blank general Agent.            |
| Research Analyst              | 研究分析员                 | Starter Agent name.                               |
| Code Reviewer                 | 代码审查员                 | Starter Agent name.                               |
| Library                       | 资料库                     |                                                   |
| Connectors                    | 连接器                     |                                                   |
| Feishu                        | 飞书                       | The product; Feishu Mail is 飞书邮箱.             |
| Settings                      | 设置                       |                                                   |
| Profile                       | 个人资料                   |                                                   |
| Security                      | 安全                       |                                                   |
| Language                      | 语言                       |                                                   |
| Space                         | 空间                       |                                                   |
| Meetings                      | 会议                       |                                                   |
| Pocket Notes                  | 随手记                     | Proposed; the product owner has not confirmed it. |
| Create (a menu entry)         | 新建                       | Opens a choice of what to create.                 |
| Create (a confirm button)     | 创建                       | Carries the action out.                           |
| Pin                           | 置顶                       |                                                   |
| Log out                       | 退出登录                   |                                                   |
| Thinking / Thinking effort    | 思考深度                   |                                                   |
| Reasoning (an Agent setting)  | 思考深度                   | The same setting as Thinking.                     |
| Move (an Agent)               | 移动                       |                                                   |
| Token                         | 令牌                       |                                                   |
| Workspace                     | 工作区                     |                                                   |
| Server                        | 服务器                     |                                                   |
| Thread                        | 话题                       | Replies under one Message.                        |
| Reply                         | 回复                       |                                                   |
| Reaction                      | 表情回应                   |                                                   |
| Forward                       | 转发                       |                                                   |
| Mention                       | 提及                       | `@` stays as it is.                               |
| Member, Person, People        | 成员                       | Also a Human's tag in the mention picker.         |
| Owner                         | 所有者                     |                                                   |
| Document                      | 文档                       |                                                   |
| File                          | 文件                       |                                                   |
| Attachment                    | 附件                       |                                                   |
| Run (an Agent's work)         | 运行                       | Noun: `运行已停止`.                               |
| Activity                      | 活动                       | What an Agent is doing or did.                    |
| Scheduled task                | 定时任务                   |                                                   |
| Undo                          | 撤销                       | Takes back the change just made.                  |
| Pause / Enable (a Routine)    | 暂停 / 启用                |                                                   |
| Wake (an Agent)               | 唤醒                       | A Routine starting an Agent.                      |
| Watch (an app)                | 监听                       | A Routine waiting for an app event.               |
| Follow-up                     | 后续消息                   | A Message sent while the Agent is working.        |
| Instructions                  | 指令                       | An Agent's instructions.                          |
| Permission                    | 权限                       |                                                   |
| Allow / Deny                  | 允许 / 拒绝                | Answers to a permission request.                  |
| Approve / Decline             | 批准 / 拒绝                | Answers to an approval.                           |
| Meeting notes                 | 会议纪要                   |                                                   |
| Meeting summary               | 会议摘要                   |                                                   |
| Voice Mode                    | 语音模式                   |                                                   |
| Dictation                     | 听写                       | Speaking text into a note, chat, or meeting.      |
| Dictation model               | 听写模型                   | Local speech-to-text model.                       |
| Cloud dictation (Soniox)      | 云端听写（Soniox）         | Avoid bare `Soniox 云端`.                         |
| Read aloud                    | 朗读                       | Reading Agent replies aloud (avoid bare `TTS`).   |
| Read-aloud engine             | 朗读引擎                   | Avoid `TTS 引擎`.                                 |
| Read-aloud model              | 朗读模型                   | Avoid `TTS 模型`.                                 |
| On-device (Local)             | 本地模型                   | Local read-aloud engine option.                   |
| System voice                  | 系统语音                   | OS/browser built-in read-aloud voice.             |
| Voice (of Read aloud)         | 音色                       | A speaker voice inside a read-aloud engine.       |
| Preview (a voice)             | 试听                       | Auditioning a voice sample.                       |
| Share GPU with chat model     | 与对话模型共享 GPU         | GPU memory coexistence setting for local models.  |
| Voice cloning consent         | 声音克隆授权提示           | Keep regulatory numbers out of the headline.      |
| Recording (of a meeting)      | 录音                       | The audio of a meeting.                           |
| Summary (of a meeting)        | 摘要                       |                                                   |
| Topics (of a meeting)         | 议题                       | Wiki Topics are 主题.                             |
| Table of contents             | 目录                       |                                                   |
| Voice provider                | 语音服务商                 | Soniox or xAI; the names stay as they are.        |
| Web search                    | 网页搜索                   |                                                   |
| Search backend                | 搜索服务                   | Tavily or Exa; the names stay as they are.        |
| Draft                         | 草稿                       |                                                   |
| Local model                   | 本地模型                   |                                                   |
| Subscription                  | 订阅                       | A model source.                                   |
| API key                       | API 密钥                   | A model provider's key; `Token` stays `令牌`.     |
| Load / Unload (a model)       | 加载 / 卸载                |                                                   |
| Download                      | 下载                       |                                                   |
| Memory (of a Computer)        | 内存                       |                                                   |
| Memory (of an Agent)          | 记忆                       |                                                   |
| Online / Offline              | 在线 / 离线                |                                                   |
| Connect / Disconnect          | 连接 / 断开连接            |                                                   |
| Sign in                       | 登录                       |                                                   |
| Password                      | 密码                       |                                                   |
| Browser                       | 浏览器                     |                                                   |
| Send / Stop                   | 发送 / 停止                |                                                   |
| Emoji                         | 表情                       |                                                   |
| Direct chat                   | 私聊                       | A chat with one person or Agent.                  |
| Sidebar                       | 侧边栏                     |                                                   |
| Widget                        | 小组件                     |                                                   |
| Dashboard / Overview          | 仪表盘 / 概览              |                                                   |
| My pages / Shared with me     | 我的页面 / 与我共享        |                                                   |
| Former member                 | 已离开的成员               |                                                   |
| Transcript                    | 转写内容                   |                                                   |
| Prompt                        | 提示词                     |                                                   |
| Email / Recipients            | 邮件 / 收件人              |                                                   |
| Cc / Bcc                      | 抄送 / 密送                |                                                   |
| Activity log                  | 活动记录                   |                                                   |
| Background tasks              | 后台任务                   |                                                   |
| Source Message                | 原消息                     | The Message a run answers.                        |
| Needs attention               | 需要处理                   |                                                   |
| Needs approval                | 待批准                     |                                                   |
| Typing                        | 正在输入                   |                                                   |
| Resend                        | 重新发送                   |                                                   |
| Context window                | 上下文窗口                 |                                                   |
| Rate limit / Quota            | 速率限制 / 配额            |                                                   |
| Computer use                  | 电脑操作                   | An Agent operating the screen.                    |
| Accessibility                 | 辅助功能                   | The macOS permission.                             |
| Screen Recording              | 屏幕录制                   | The macOS permission.                             |
| Diff / Script                 | 差异 / 脚本                |                                                   |
| Granted / Declined            | 已授权 / 已拒绝            |                                                   |
| Not now / Skip for now        | 以后再说 / 暂时跳过        |                                                   |
| Apply                         | 应用                       | Verb on a card; `应用` is also App.               |
| Artifact directory            | 产出目录                   |                                                   |
| Account                       | 账号                       | `系统账号` for an operating system user.          |
| Insight                       | 洞察                       |                                                   |
| Bio                           | 简介                       |                                                   |
| Organization                  | 组织                       |                                                   |
| Repository / Channel          | 仓库 / 频道                |                                                   |
| AI app                        | AI 应用                    | Claude Code, Codex and the like.                  |
| Coding agent                  | 编程 Agent                 |                                                   |
| Extension                     | 扩展程序                   | A browser extension.                              |
| Ready                         | 就绪                       |                                                   |
| Cloud Computer                | 云端电脑                   |                                                   |
| Troubleshoot                  | 排查问题                   |                                                   |
| GPU / Unified / System memory | 显存 / 统一内存 / 系统内存 |                                                   |
| Disk                          | 磁盘                       |                                                   |
| Endpoint / Gateway            | 端点 / 网关                |                                                   |
| Context / Capabilities        | 上下文 / 能力              | Of a model.                                       |
| Publisher / License           | 发布者 / 许可证            |                                                   |
| Parameters                    | 参数量                     | Of a model.                                       |
| Model source                  | 模型来源                   |                                                   |
| Docs                          | 文档                       | The short form of Documents in search.            |
| Search scope                  | 搜索范围                   | Messages, Members, Docs or Rooms.                 |
| Folder                        | 文件夹                     |                                                   |
| Upload / Import               | 上传 / 导入                |                                                   |
| Rename                        | 重命名                     |                                                   |
| Move (a file or folder)       | 移动                       |                                                   |
| Duplicate                     | 创建副本                   | A copy beside the original.                       |
| Owned by Me / My Documents    | 我的页面                   | Older names of My pages.                          |
| Viewer / Editor / Manager     | 查看者 / 编辑者 / 管理者   | Roles on a shared Document.                       |
| Expand / Collapse             | 展开 / 收起                | Never `关闭` for folding a tree.                  |
| Trash                         | 回收站                     |                                                   |
| Archives (file type)          | 压缩包                     | Compressed files; `归档` is the archive action.   |
| Apps (the page)               | 连接器                     | An older name of Connectors.                      |
| Provider (of an account)      | 应用方                     | The service a connected account belongs to.       |
| Active (a connection)         | 正常                       | A status; `已启用` is for a saved key.            |
| Auto reminders                | 自动提醒                   |                                                   |
| Popup (authorization)         | 弹窗                       | `拦截` for a popup the browser blocked.           |
| Back / Forward / Reload       | 返回 / 前进 / 重新加载     | Buttons of the URL preview panel.                 |
| Tab (in a browser)            | 标签页                     |                                                   |
| Sources (of the Profile)      | 来源                       | What Another Me reads to write the Profile.       |
| Timeline                      | 时间线                     | A Wiki collection, and a list of periods.         |
| Employment / Education        | 工作经历 / 教育背景        | Sections of the Profile Background timeline.      |
| Projects / Topics             | 项目 / 主题                | Wiki collections.                                 |
| People / Companies            | 人物 / 公司                | Wiki collections.                                 |
| Daily / Weekly report         | 日报 / 周报                |                                                   |
| Highlights / Next             | 要点 / 接下来              | Sections of a report card.                        |
| Personal Knowledge Graph      | 个人知识图谱               | The Wiki's graph of pages.                        |
| Personal Wiki                 | 个人 Wiki                  | Where a Document is visible.                      |
| Session (a Wiki page)         | 会话记录                   | Not `会话`, which is the browser session.         |
| Playhead (of the Timeline)    | 游标                       | The marker a day or week rests under.             |
| Email (an address)            | 邮箱                       | `邮件` is a message that is sent.                 |
| Keep (a Wiki page)            | 保留                       | The opposite of Delete in the Wiki directory.     |
| Session (a sign-in)           | 登录 / 浏览器会话          | `会话` only for the browser session.              |
| Panel, Panel view             | 面板、面板视图             | A view in the Room's side panel.                  |
| Collaboration                 | 协作                       | The panel on how a Room's Agents work together.   |
| Coordinator                   | 协调者                     | The Agent that leads a collaboration.             |
| Handoff / Report              | 交接 / 汇报                | How Agents pass work on in team.md.               |
| Revision (of team.md)         | 第 N 版                    | `team.md` itself stays as it is.                  |
| Sponsor (of an Agent)         | 创建者                     | The Human who created the Agent.                  |
| Avatar                        | 头像                       |                                                   |
| Runs on                       | 运行位置                   | Where an Agent runs: Computer and Runtime.        |
| Leave (a Room)                | 离开                       |                                                   |
| Share conversation            | 分享对话                   | A read-only link to a snapshot of the chat.       |
| Snapshot / Share link         | 快照 / 分享链接            |                                                   |
| Revoke                        | 撤销                       | Withdraws a share link.                           |
| Yours                         | 你的                       | The tag on an Agent you created.                  |
| Reconnect This Computer       | 重新连接这台电脑           | A desktop menu item; quote it as shown.           |
| Diagnostics                   | 诊断信息                   | Logs and settings sent to support.                |
| Keep online                   | 保持在线                   | A desktop setting.                                |
| Menu bar / System tray        | 菜单栏 / 系统托盘          | Where the desktop app lives.                      |
| Comment                       | 评论                       |                                                   |
| Collaborator                  | 协作者                     | A person editing the same Document.               |
| Share (a Document)            | 分享                       |                                                   |
| Page history / Checkpoint     | 页面历史 / 版本            | A saved point in a Document's history.            |
| Edit / Read (document mode)   | 编辑 / 阅读                |                                                   |
| Link access                   | 链接权限                   | Who can open a Document's share link.             |
| Can view / Can edit           | 可查看 / 可编辑            |                                                   |
| Reset link                    | 重置链接                   |                                                   |
| Recovery copy                 | 恢复副本                   |                                                   |
| Document Asset                | 文档资源                   | A file stored with a Document.                    |
| Canvas                        | 画布                       |                                                   |
| Full screen                   | 全屏                       |                                                   |
| Basic preview                 | 基础预览                   | A file shown without its own renderer.            |
| Media type                    | 媒体类型                   |                                                   |
| Integrity verification        | 完整性校验                 | Checking a downloaded file.                       |
| Sandbox / Renderer            | 沙盒 / 渲染器              |                                                   |
| Workbook / Sheet / Cell       | 工作簿 / 工作表 / 单元格   |                                                   |
| Zoom in / Zoom out / Reset    | 放大 / 缩小 / 重置缩放     |                                                   |
| Fit (a diagram)               | 适应窗口                   |                                                   |
| Diagram                       | 图表                       | A Mermaid diagram.                                |
| Drafting                      | 正在起草                   |                                                   |
| Original file                 | 原文件                     |                                                   |
| Float (a window)              | 悬浮                       | The floating Voice Mode window.                   |
| Live Voice                    | 实时语音                   | Real-time two-way voice (avoid `Grok`).           |
| Speech-to-text                | 语音转文字                 | ASR model section and capability label.           |
| Text-to-speech                | 文字转语音                 | TTS model section and capability label.           |
| Speaker                       | 发言人                     |                                                   |
| ASR provider                  | ASR 服务商                 | `语音服务商` is the Voice provider.               |
| Selection (for Voice Mode)    | 选中内容                   | Text a person points Voice Mode at.               |
| Voice materials               | 语音材料                   | What a person gives Voice Mode to read.           |
| Recording target              | 录音对象                   |                                                   |
| Hardware voice focus          | 录音区域                   | The part of the page a voice device records.      |
| Work Item                     | 工作项                     |                                                   |
| Tenant                        | 工作区                     | The same as Workspace.                            |
| Todo                          | 待办                       |                                                   |
| Assignees                     | 负责人                     |                                                   |
| Priority                      | 优先级                     |                                                   |
| Execution / Attempt N         | 执行 / 第 N 次尝试         |                                                   |
| Idle / Working                | 空闲 / 工作中              | An Agent's state.                                 |
| Interrupted / Ended           | 已中断 / 已结束            | A run's state.                                    |
| Live activities               | 实时活动                   |                                                   |
| Input / Output / Changes      | 输入 / 输出 / 改动         | Sections of a run step.                           |
| Tool call                     | 工具调用                   |                                                   |
| Unknown Actor                 | 未知成员                   | An avatar with no known person.                   |
| To-do list                    | 待办事项                   | A section of a meeting summary.                   |
| Hue / Saturation / Brightness | 色相 / 饱和度 / 亮度       |                                                   |

## Style

- Put one space between Chinese and Latin letters or digits: `连接 Agent`,
  `3 条未读消息`.
- Use full-width punctuation in sentences (`，` `。` `：` `？`) and `…` for an
  ellipsis.
- Labels, buttons, menu entries and tooltips have no closing period. Full
  sentences do.
- Address the Human as `你`, not `您`.
- Prefer the short everyday word a native app would use over a literal
  rendering of the English.
- Name a place in the interface by its label on screen, in Chinese quotation
  marks or as a path: `“消息”`, `设置 › 模型`.
- Keep every `{placeholder}` and `<tag>` of the English source; move them to
  where the Chinese sentence needs them.
