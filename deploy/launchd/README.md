# macOS 自动补发和 ROI 巡查

两个任务独立运行。加载后可能在千川创建计划或修改出价，只在已授权的店铺启用。更新已有部署时先核对当前 LaunchAgent 的 Label，避免同店重复加载。

## 自动发布

在本机已有的 `plan-publisher/daily-plan-config.json` 顶层设置 `"productsPerPlan": 10`。支持 1 至 30 件，目录耗尽时保留原来的不足额发布逻辑。选品按上海日期去重，保留历史发布凭据、未决隔离和次日休息规则。

每台机器配置一份 `plan-retry.plist.example`。任务每分钟检查本地账本，按现有 1、5、15 分钟退避时间处理已证明未提交的计划和可重试的账户发现失败。任务沿用发布开关、暂停名单、账本锁和店铺租约。没有到期记录时不访问千川。首次发布仍由完整巡查触发。

## ROI 巡查

每家店配置一份 `roi-SHOP_KEY.plist.example`。用唯一的非敏感短名称替换文件名、Label 和日志路径中的 `SHOP_KEY`。将 `SHOP_NAME`、`ACCOUNT_ID` 换为本机店名及已核实的千川账户 ID。店名须与店铺 ID 和登录档案名一致。账户须与配置或同店唯一的发布身份记录一致。

示例每小时第 17 和 47 分钟运行，可将两分钟值一起平移以错开不同店铺。任务独立于发布开关，检查当天商品自选的控成本投放，选择每页 100 条和“有消耗”。仅当整体消耗大于 1 元且综合营销 ROI 目标小于 5 时，将目标调到 10.5。提交后无法回读时保留待核实记录，避免重复提交。升级时请保留原有待核实记录，旧版单店目录 `data/jin-roi/` 如有待核实文件，应在停用旧任务后移到相应的 `data/roi-shops/<账户 ID>/`。

## 加载与核验

1. 复制所需模板到本机 `~/Library/LaunchAgents/`，以实际 Label 命名并使用 `.plist` 后缀。替换全部占位符、项目绝对路径和 Node 可执行文件路径，确保项目的 `logs/` 目录可写。
2. 对每份文件执行 `plutil -lint "$PLIST"`。这里 `PLIST` 指该文件的绝对路径，`LABEL` 指其中的 Label。首次安装用 `launchctl bootstrap "gui/$(id -u)" "$PLIST"`。
3. 用 `launchctl print "gui/$(id -u)/$LABEL"` 查看调度状态和退出码，核对对应的日志。停用时执行 `launchctl bootout "gui/$(id -u)/$LABEL"`。请勿提交已替换的本机文件。
