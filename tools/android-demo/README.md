# Android Demo 真机回归

公开版使用示例包名。请在仓库根目录启动，设置 SUDPANEL_ADB_PATH、SUDPANEL_DEMO_HOST 和 SUDPANEL_DEMO_GAME、SUDPANEL_DEMO_LOBBY（以 / 开头的完整 Activity 路径）。工作台使用本地 android-demo.properties 的 workbench_host 及 SUDPANEL_DEMO_WORKBENCH_GAME、SUDPANEL_DEMO_WORKBENCH_HOME。需 Python 3、兼容的 Demo 和 macOS Swift 工具链。涉及测试币的套件仅用于授权测试账号。

Runtime 默认从手机前台已打开的 Demo 首页开始，支持 工作台宿主 和 测试宿主。可选择原始包或插件包；执行器根据 Runtime 首页标题和菜单自动识别 Cocos 原始包或 Unity 插件包，并在报告 runtimeProfile 中记录类型。两种包共用测试点编号与功能预期，分别定位按钮及读取对应回调，原始包缺少的入口记为 SKIP。SUD 套件仍使用 SUD C# API Test。平台支持 USB 或已配对的无线 ADB，创建任务时绑定所选设备。

Runtime 有 73 个检查点。SUD 全套有 151 个，含赠 100、扣 3、原单退 3 的测试币操作。仅 API 测试有 105 个，广告专项有 38 个。单独的测试币专项有 3 个。普通重试会排除不适用项和测试币写入分组。

运行 python3 platform_run.py runtime --list 查看清单。专项分别使用 sud-api、sud-ads 或 sud-wallet。报告保存在平台数据目录的 android-demo-runs，包含逐项结果、可取得的日志和屏幕或 Android 对照证据。可读日志优先使用 logcat，必要时读取当前进程的 vConsole。通过、失败、阻塞、不适用分别对应 PASS、FAIL、BLOCKED、SKIP。
