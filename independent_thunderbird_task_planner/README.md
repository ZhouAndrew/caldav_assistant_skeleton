# Thunderbird Task Planner

独立 Thunderbird 插件。设计见 [任务计划插件设计](../docs/independent-thunderbird-task-planner-design.md)。

在 Thunderbird 153.1 中加载 XPI 后，从扩展菜单打开「任务计划」。普通任务编辑窗口的「规划」页签用于预计耗时与关联事件。插件任务列表保存自己的筛选条件，可手动读取原生任务页的筛选。排序号单独编辑，上移和下移交换相邻可见任务的排序号。

「今日计划」的日历预览按小时显示当前可见任务的已排程事件、当天已归档事件、手动关联事件和预计排程。可勾选「显示其他日历事件」对照同日的空档。双击已生成的事件打开 Thunderbird 的只读详情，双击预计排程打开源任务。卡片右键使用 Thunderbird 的日历项目菜单，支持剪切、复制、粘贴和转换。任务筛选与提醒排程的筛选仍可独立使用。已排程的时段会在预览中保留。开启忙碌避让后，排程会考虑所有已启用日历。旧关联遇到 UID 重复时，可在任务的「规划」页重新选择事件所属日历。

在插件设置里填写今日可用时间段。新设置默认开启日历提醒。选择可写目标日历并保存可用时段后，插件自动同步计划事件。可以为同一事件填写多个提前分钟数，例如 `10，5，0`。计划事件的描述带有只读便条，Thunderbird 插件的原生事务接口阻止手工修改。其他客户端的日历权限由各自的服务端和客户端控制。历史快照独立保留。

## WordPress

安装提供的 LauncherOnOS Daily Log REST 1.0.0，按它的说明绑定当天文章。用具备 diary read 和 append capability 的账号与应用密码，在插件设置填写 HTTPS 站点根地址。填写完整后插件自动通过 HTTPS 读取日记接口以验证凭据。应用密码保存在 Thunderbird 密码管理器中，旧版保存的密码会自动迁移。留空可保留同站点、同账号的密码，勾选清除并保存会移除密码并停用上传。

上传使用 `GET /wp-json/launcheronos/v1/daily-log/today` 取得日期和文章 ID，再使用同一路径 POST。归档 ID 是稳定的幂等键，重试保留第一次读到的文章绑定。WordPress 的 API 只接受站点当天的数据。跨日归档保留为待处理，可在「历史」查看错误。WordPress 连接或权限错误由独立队列处理。

## 构建和验证

```sh
npm ci
npm test
npm run package
```

每次打包都生成唯一的 XPI 文件名、包内构建标识和 SHA-256 文件。

安装真实 Thunderbird，准备 Python 的 Radicale 和 Marionette 驱动，再用空白配置执行：

```sh
python tests/native.py --thunderbird /path/to/thunderbird --xpi /path/to/package.xpi --report /tmp/planner-report.json
```

测试使用独立的临时 Thunderbird 配置和本地日历数据。加上 `--check-alarm` 可验证空闲 CalDAV 请求频率、到点触发和原生提醒窗口。WordPress 单元测试覆盖接口契约、跨日和重绑拒写，以及请求已经提交但响应丢失后的去重重试。

可用真实的隔离 WordPress 环境执行 `node tests/wordpress-live.mjs`。测试环境须安装 LauncherOnOS Daily Log REST 1.0.0 并绑定当天的测试文章。通过 `PLANNER_TEST_WORDPRESS` 传入包含 `fixture: true`、`site`、`user`、`password` 的 JSON。测试会向绑定的文章写入一条可识别的记录并回读。


## 任务与事件生命周期

- 编辑标题、耗时、顺序或已应用的筛选字段时，重排尚未开始的分段，并保留可复用事件的 UID。
- 任务在开始前完成、取消、删除或退出计划筛选时，撤销未来分段的提醒。已开始的分段归档并保留原事件。
- 提前完成的归档同时记录计划时段与实际完成时间。缺少任务完成时间时，标注检测到完成的时间。排程从当前可用时间起使用已释放的时段。
- 重开任务后重新参与排程。既有归档保留，上一轮的已归档分段不扣减新一轮预计耗时。
