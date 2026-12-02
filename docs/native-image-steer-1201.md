# 用户级沙箱带图和换模型插话联调

本改造基于 `openclaw6.6_1201`，只发布 Channel。使用沙箱现有 OpenClaw，已用 npm 发布的 `2026.6.6` 验证。安装时使用本分支的 Channel 构建产物，并按现有插件更新流程重启 Gateway。

## 路径与边界

- 同模型、同图片输入能力的插话走既有文本 steer。Channel 把图片绑定到原 dispatcher，在文字里附一个内部引用。
- `xiaoyiprovider.wrapStreamFn` 在模型请求副本里去掉引用，并把结构化图片加回对应的用户消息。该 run 的后续模型调用和重试可以复用图片，run 结束释放数据。每个 run 最多暂存 32 MiB 的 Base64 字符。OpenClaw 会话记录里保存文本引用。
- 每次发给模型的系统提示都带有「本轮模型输入能力」。内容根据本次实际请求使用的 `input` 写成「支持图片输入」或「仅支持文本输入」，包括工具轮次、模型 steer 和回退。客户端省略 `modelInput` 时仍按仅支持文本处理。
- 后续插话只等图片准备和提交结果。Provider 匹配到引用后才确认带图插话，已接管的更新任务保留输出归属。
- 图片处理失败、插话未能加入活跃 run 或完整轮次未获准派发时，给该请求发送一条普通文字终帧，请用户重试。运行时已退出且会话已空闲时，可以开启普通新轮次。跨输入能力、不兼容的模型切换和会话重置沿用原有边界。
- 兼容的模型切换复用内部引用。当前和目标模型必须都在 `models.providers.xiaoyiprovider.models` 中，使用同一个 OpenAI Completions 端点，执行配置一致。模型 ID、名称和定价可以不同。同一次模型请求若含多个选择，采用最后一条显式选择。run 正常结束后保存已生效的选择，供下一轮使用。run 内的 OpenClaw 状态工具仍可能显示启动时的模型。

## 验收

1. 将 `messages.queue.mode` 设为 `steer`。选择经过 `xiaoyiprovider` 的多模模型。确认 A、B、C 使用同一模型且均传 `modelInput: ["text", "image"]`。
2. A 触发一个足够长的工具调用。工具开始后，B 上传图片并提问，紧接着 C 发送纯文本。B 会记录 `Input reference queued`。C 可以在 A 工具结束前提交。
3. 确认只有一个 dispatcher 和一个 run。下一次模型 HTTP 请求包含 A 的工具结果、B 的文字及 `image_url`，然后是 C 的文本。如果 C 到达时下一次调用已开始，C 在随后的 steer 边界进入。
4. 验证 B 下载失败、活跃 run 拒绝或 run 结束仍未消费 B 时，B 只收到一条普通文字终帧，JSON-RPC 响应通过 `result` 返回。B 确认后无更新任务时，输出切到 B。有 C 接管时，B 收到独立终帧，回复继续走 C。
5. 单独选择一对已配置且兼容的模型，A 用原模型触发工具，B 切到目标模型并插话。A 的工具只执行一次。检查下一次和后续模型请求的 `model` 都是目标值。如果 B、C 同时进入一次请求并分别显式选了模型，应采用 C 的选择。

本地 `npm test -- tests/multimodal-wire.test.ts` 使用未修改的 OpenClaw Agent、文本 steer 入口和 HTTP 序列化，模型服务响应由测试模拟。
