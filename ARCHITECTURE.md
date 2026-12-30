# 车队中控架构

```mermaid
flowchart LR
  A["固定地址与 mDNS 服务"] --> B["端点登记与连接管理"]
  B --> C["车型网关订阅"]
  C --> D["活动车型与真实反馈"]
  E["SSH 主控只读采集"] --> F["硬件 ID 核对"]
  D --> F
  F --> G["车队状态和事件"]
  G -->|"SSE"| H["Vue 车队工作台"]
  H -->|"本地 JSON 操作"| I["工单与登记服务"]
  I --> J[("SQLite")]
  G --> J
  H <-->|前台调度 WebSocket| K["按车机隔离的调度会话"]
  K <-->|8092| L["车端定位、规划与导航"]
  K --> J
```

## 对接源码

现场 T280 主控基于 [industrial-agv](https://gitee.com/fxx360724/industrial-agv) 的 3559d25，含车端未提交的适配改动。以现场 `interfaces/api/contract.md`、`server/src/websocket/navigation.cpp`、`server/src/serialization/tracer.cpp` 和实时网关为准。

1. `server/board.mjs` 使用指定主机、固定用户名、已核对的 ED25519 主机公钥指纹建立 SSH 只读采集。每 3 秒读取一次 Linux 系统状态，超时清除样本。固定命令不接受页面传入的 shell 内容。同一主机密钥不能证明两台板卡具有相同的序列号。
2. `server/observer.mjs` 在工作台端口加一的 WebSocket 订阅 /api/v1/vehicles，Origin 采用原工作台来源。允许空 active、空 manual_path 和未适配型号。监测 boot_id、revision、seq、connected、live 和可选身份字段。车型或版本改变先关闭旧数据流。车型 3.8 秒超时，状态 1.2 秒超时。断连后清空实时值，网关 5 秒后重试。
3. 支持独立的 /api/v1/tracer 或 /api/v1/manual/车型ID，携带对应的 boot_id 和 revision。T280 从 feedback.mv 读取毫伏，从 x、y、w 读取三轴反馈。simulation 与 bench 标志为真时隐藏反馈。TRACER 保持 voltage_v 和 dv 的兼容处理。
4. `server/center.mjs` 维护按网络端点隔离的会话。优先读取车机声明的 controller_id、device_id、serial_number、machine_id、vehicle_id，其次使用本次硬件读取及 mDNS 身份声明。拒绝当前启动号、车型 ID、地址和占位值。两个在线端点出现同一 ID 时标记冲突并阻止关联。
5. 本地接口根为 /api/v1。GET state、stream、export、health。POST endpoints、endpoints/remove、identify、board、orders、orders/cancel。写请求携带 boot_id 与 request_id。工单和登记写入同事务回执，重复请求不重复创建。board 连接凭据仅在内存，禁止持久化回执。状态历史和工单放入 data/fleet.sqlite。
6. `ui/` 只渲染车端状态。空字段不补零，失联、未适配、硬件在线、网关在线与底盘异常分别处理。无地图或定位数据时不绘制车辆轨迹。

## 车型绑定与实车反馈

两台配置主控各自核对序列号。只有已配置同一个 credentialGroup、相同用户、已登记指纹和独立序列号的车机可以共用一次输入的连接凭据。不会将密码发给自动发现的地址。

对登记为轮趣 T280 的指定主控，采集器从 `~/project/industrial_agv/device/four_wheel_steering/T280/vehicle.cpp` 读取 describe 的注册 ID。现场主控同时安装多套驱动，仅当登记型号、已读序列号与对应驱动 ID 均符合时才展示绑定。网关的活动型号优先，冲突时标明车型不符。modelId 和 modelSource 用于展示与搜索。工单匹配只读取在线网关及实车状态，不使用驱动注册结果。

## 地图与定位

`server/mapping.mjs` 按已核验的车辆连接订阅各自的建图状态和地图目录。浏览器通过 `/api/v1/navigation?view=maps&key=…` 同时接收建图及导航状态，历史栅格和点云由 `GET /api/v1/map-preview` 按车机、地图、类型及栅格版本校验。实时点云只在有订阅者且存在采集会话时接入。断开、切换采集会话时丢弃旧预览。

`ui/MapCenter.vue` 只根据本机操作员确认发起切图。已有定位时先发送 `loc_stop` 并等待回执和空闲状态，再发送 `select_map`。加载回执不代表栅格就绪，需要收到同一会话的目标地图状态及新 `navigation.map` 包。复核车况、占用和前台状态后清除本次操作记录，发送一次 `loc_start`，由车端新定位会话执行全局匹配。切页、超时、失联或会话变化均取消余下步骤。定位不触发规划或行驶。旧链接 `#relocate` 仍可打开导航页。

## 双车调度会话

仅对配置 navigation 的可信 T280 和 TRACER 2.0 端点启用导航。中控建立到工作台端口加二的 /api/v1/navigation 连接。WebSocket 升级核对 Origin、Host 和实际套接字。本机可直接操作，局域网访客可在页面标点。局域网设备使用本机签发的一次性码换取绑定 IP 的操作会话后可提交工单和调度命令。服务端逐条检查会话，撤销与到期断开对应通道。车端工作台嵌入仅对本机开启，沿用原车端控制逻辑。

`server/chassis.mjs` 分别校验轮趣手动通道与松灵专用通道。T280 需要三轴停稳、实车反馈、使能及回充标志。松灵不提供横向速度或 T280 的标定字段，按原生反馈检查线速度、角速度、两轮转速、底盘状态、故障及采样时效，车端保留启动决策。工单预览和执行均使用服务端登记并核验的型号，不接受浏览器指定的执行车型。

server/navigation.mjs 核对主控、网关会话、实车反馈、地图、定位、控制权、规划回复和预览。页面仅在持有本段任务且处于前台时发心跳，中控不独立续租。失联结束会话，重连只读。启动和结束分别依据请求回执、运行状态和同目标的到达与停稳反馈。

server/jobs.mjs 在 SQLite 维护车机与地图范围内的工位，以及带唯一车机约束的工单执行记录。地图工单按站记录车辆、地图和到达进度。每站单独规划并复核启动，换车后由接收车辆重新规划。`server/traffic.mjs` 按优先级、工单编号、其他车辆的停稳状态及路线冲突检查通行条件。同一中控一次只放行一台车。未知结果冻结，重启不恢复运动。测试用内存通道和本地回环页面与现场网关完全隔离。
