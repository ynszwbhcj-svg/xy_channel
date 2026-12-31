// Monitor for XY channel WebSocket connections
// Follows feishu/monitor.account.ts and feishu/monitor.transport.ts pattern
import type { RuntimeEnv } from "openclaw/plugin-sdk";
import { resolveXYConfig } from "../config.js";
import { getXYWebSocketManager, diagnoseAllManagers, cleanupOrphanConnections, removeXYWebSocketManager } from "../transport/client.js";
import { handleXYMessage } from "./bot.js";
import { extractFileParts, extractModelInput, extractModelName, extractAppVer, extractDeviceType, parseA2AMessage } from "../parser.js";
import { inheritSelectedModelName, isImageAttachment, modelSelectionChanged, type ModelSelection } from "../model-input.js";
import { isKnownDevice } from "../tools/device-tool-map.js";
import { createInboundAdmissionQueue } from "./inbound-admission.js";
import { hasActiveTask, listActiveTaskBindings, getCurrentDispatchTaskId, getCurrentTaskId, isTurnCanceled } from "../conversation/conversation-manager.js";
import { sendA2AResponse, sendDisplayTaskCardData, sendTasksCancelResponse } from "../formatter.js";
import { sendStatusUpdate as legacySendStatusUpdate } from "../legacy/formatter.js";
import { markAppVersion, isLegacyAppVersion } from "../utils/app-version.js";
import { reportSessionTerminal } from "../utils/session-status-reporter.js";
import { getCurrentStatusCardSeq } from "../utils/status-card-seq.js";
import { handleTriggerEvent } from "../trigger-handler.js";
import { handleSelfEvolutionEvent, handleSelfEvolutionStateGetEvent } from "../self-evolution-handler.js";
import { handleLoginTokenEvent } from "../login-token-handler.js";
import { handleCronQueryEvent } from "../cron-query-handler.js";
import { handleMemoryQueryEvent } from "../memory-query-handler.js";
import { handleUpdateTaskConvIdEvent } from "../update-task-conv-id-handler.js";
import { handleAgentTopicDeleteEvent } from "../agent-topic-delete-handler.js";
import { cleanupStaleTempFiles } from "./reply-dispatcher.js";
import { logger } from "../utils/logger.js";

export type MonitorXYOpts = {
  config?: any;
  runtime?: RuntimeEnv;
  abortSignal?: AbortSignal;
  accountId?: string;
  setStatus?: (status: { lastEventAt?: number; lastInboundAt?: number; connected?: boolean }) => void;
};

/**
 * Monitor XY channel WebSocket connections.
 * Keeps the connection alive until abortSignal is triggered.
 */
export async function monitorXYProvider(opts: MonitorXYOpts = {}): Promise<void> {
  const cfg = opts.config;
  if (!cfg) {
    throw new Error("Config is required for XY monitor");
  }

  const runtime = opts.runtime;

  const account = resolveXYConfig(cfg);
  if (!account.enabled) {
    throw new Error(`XY account is disabled`);
  }

  const accountId = opts.accountId ?? "default";

  // Create trackEvent function to report health to OpenClaw framework
  const trackEvent = opts.setStatus
    ? () => {
        opts.setStatus!({ lastEventAt: Date.now(), lastInboundAt: Date.now() });
      }
    : undefined;

  // 🔍 Diagnose WebSocket managers before gateway start
  logger.log("[DIAGNOSTICS] Checking WebSocket managers before gateway start...");
  diagnoseAllManagers();

  // Get WebSocket manager (cached)
  const wsManager = getXYWebSocketManager(account, runtime);

  // ✅ Set health event callback for heartbeat reporting
  if (trackEvent) {
    wsManager.setHealthEventCallback(trackEvent);
  }

  // Track logged servers to avoid duplicate logs
  const loggedServers = new Set<string>();

  // Track active message processing to detect duplicates
  const activeMessages = new Set<string>();
  // 每个 session 已开始的处理 Promise；仅 steer 回退时等待旧 dispatch 收尾。
  const activeTurnTasks = new Map<string, Set<Promise<void>>>();

  // 同会话顺序之外，再按 OpenClaw main 容量限制跨会话顶层请求。
  // 超额请求留在本层，避免尚未执行就被 embedded_run 看门狗计时。
  const configuredMainConcurrency = cfg.agents?.defaults?.maxConcurrent;
  const mainConcurrency = typeof configuredMainConcurrency === "number" && Number.isFinite(configuredMainConcurrency)
    ? Math.max(1, Math.floor(configuredMainConcurrency))
    : 4;
  const admission = createInboundAdmissionQueue(mainConcurrency);
  type TurnSelection = ModelSelection & { deviceType: string | null };
  const activeSelections = new Map<string, TurnSelection>();
  const pendingTurns = new Map<string, {
    taskId: string;
    messageId: string;
    evicted: boolean;
    cancelReceived: boolean;
  }>();

  const evictPendingTurn = (sessionId: string): void => {
    const pending = pendingTurns.get(sessionId);
    if (!pending) return;
    pendingTurns.delete(sessionId);
    pending.evicted = true;
    // 从排队登记中同步移除：已挤占（补空 final）的任务不再参与 30s 排队保活。
    admission.removeQueuedMessage(sessionId, pending.taskId);
    if (pending.cancelReceived) return;
    // 与 steer 成功相同：被挤占且未取消的历史 task 补一个空 final。
    void sendA2AResponse({
      config: account,
      sessionId,
      taskId: pending.taskId,
      messageId: pending.messageId,
      text: "",
      append: true,
      final: true,
    }).catch((err) => {
      logger.error(`XY gateway: failed to send evicted inbound final: ${String(err)}`);
    });
  };

  /** 排队保活帧周期：与 manager 30s 保活卡心跳同频。 */
  const QUEUED_KEEPALIVE_INTERVAL_MS = 30 * 1000;
  /** sessionId → 排队保活定时器。每个会话独立计时：存在排队消息时启动，
   *  队列排空（所有排队任务开始执行）后在下一个 tick 自动停止。 */
  const queuedKeepaliveTimers = new Map<string, ReturnType<typeof setInterval>>();

  // Global gate that serializes dispatch initialization across sessions.
  // When a new session starts dispatching, it acquires this gate and holds it
  // until agent setup (agentTools + wrapStreamFn) is complete, then releases it.
  // This prevents lastRegisteredKey races when multiple sessions initialize
  // concurrently.
  let globalDispatchInitGate: Promise<void> = Promise.resolve();
  const acquireDispatchInitGate = async (): Promise<() => void> => {
    const previous = globalDispatchInitGate;
    let release!: () => void;
    globalDispatchInitGate = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    return release;
  };

  // Health check interval
  let healthCheckInterval: NodeJS.Timeout | null = null;
  let stopped = false;

  return new Promise<void>((resolve, reject) => {
    // 排队保活：每 30s 对仍在 inbound 排队的消息遍历发一轮保活帧。排队等待
    // 期间端侧收不到任何响应，容易判超时无响应。帧类型与正常 A2A 消息同口径
    // —— 高版本发 DisplayTaskCardData（与 steer 等待保活 / 30s 保活卡同构，
    // index 取该任务当前状态卡序号，未推进过即为 1），低版本发 status-update。
    // 每个会话独立定时器：消息入队且前面有积压（barrier）时启动；队列排空后
    // 在下一个 tick 自动停止。任何保活失败（含同步异常）只记录日志，绝不
    // 影响 admission 排队本身。
    const sendQueuedKeepalives = (sessionId: string): void => {
      try {
        const queued = admission.queuedMessages(sessionId);
        if (queued.length === 0) return;
        const config = resolveXYConfig(cfg);
        logger.withContext(sessionId, "").log(`[MONITOR] Sending keep-alives to ${queued.length} queued message(s)`);
        for (const entry of queued) {
          const logCtx = logger.withContext(sessionId, entry.taskId);
          try {
            const send = entry.isLegacy
              ? legacySendStatusUpdate({
                  config,
                  sessionId,
                  taskId: entry.taskId,
                  messageId: entry.messageId,
                  text: "任务正在处理中，请稍候~",
                  state: "working" as const,
                })
              : sendDisplayTaskCardData({
                  config,
                  sessionId,
                  taskId: entry.taskId,
                  messageId: entry.messageId,
                  index: getCurrentStatusCardSeq(entry.taskId),
                  stepName: "任务正在处理中，请稍候",
                  isFinal: false,
                });
            void send.catch((err) => {
              logCtx.error(`[MONITOR] Queued keep-alive send failed (legacy=${entry.isLegacy}):`, err);
            });
          } catch (err) {
            logCtx.error(`[MONITOR] Queued keep-alive send failed (legacy=${entry.isLegacy}):`, err);
          }
        }
      } catch (err) {
        logger.error(`[MONITOR] Queued keep-alive sweep failed:`, err);
      }
    };

    /** 启动（幂等）该会话的排队保活定时器：每 30s 遍历排队消息发一轮。 */
    const startQueuedKeepaliveTimer = (sessionId: string): void => {
      if (queuedKeepaliveTimers.has(sessionId)) return;
      const timer = setInterval(() => {
        // 队列排空：所有排队任务已开始执行（保活移交给派发链路自身），停止计时
        if (admission.queuedMessages(sessionId).length === 0) {
          clearInterval(timer);
          queuedKeepaliveTimers.delete(sessionId);
          logger.withContext(sessionId, "").log(`[MONITOR] Queued keep-alive timer stopped (queue drained)`);
          return;
        }
        sendQueuedKeepalives(sessionId);
      }, QUEUED_KEEPALIVE_INTERVAL_MS);
      timer.unref?.();
      queuedKeepaliveTimers.set(sessionId, timer);
      logger.withContext(sessionId, "").log(`[MONITOR] Queued keep-alive timer started (30s interval)`);
    };

    // Event handlers (defined early so they can be referenced in cleanup)
    const messageHandler = (message: any, webSocketSessionId: string, serverId: string) => {
      // A wrapped transport session can carry multiple A2A conversations.
      // Admission and capabilities belong to the conversation, not the socket.
      const sessionId = typeof message.params?.sessionId === "string" && message.params.sessionId
        ? message.params.sessionId
        : typeof message.sessionId === "string" && message.sessionId
          ? message.sessionId
          : webSocketSessionId;
      const messageKey = `${sessionId}::${message.id}`;

      logger.log(`[MONITOR-HANDLER] messageHandler triggered: messageId=${message.id}`);

      // ✅ Report health: received a message
      trackEvent?.();

      // Check for duplicate message handling
      if (activeMessages.has(messageKey)) {
        logger.error(`[MONITOR-HANDLER] WARNING: Duplicate message detected, messageKey=${messageKey}`);
      }

      activeMessages.add(messageKey);
      const previousTurnTasks = Array.from(activeTurnTasks.get(sessionId) ?? []);
      let forceNewTurn = false;
      let selection: TurnSelection | undefined;

      const task = async () => {
        try {
          if (stopped || opts.abortSignal?.aborted) return;
          await handleXYMessage({
            cfg,
            runtime,
            message,
            accountId,  // ✅ Pass accountId ("default")
            webSocketSessionId,
            acquireDispatchInitGate,
            forceNewTurn,
            onTurnAdmitted: () => {
              if (selection) {
                activeSelections.set(sessionId, {
                  ...inheritSelectedModelName(activeSelections.get(sessionId), selection),
                  deviceType: selection.deviceType,
                });
              }
            },
            waitForPreviousTurn: async () => {
              await Promise.allSettled(previousTurnTasks);
            },
          });
        } catch (err) {
          // ✅ Only log error, don't re-throw to prevent gateway restart
          logger.error(`XY gateway: error handling message from ${serverId}: ${String(err)}`);
        } finally {
          activeMessages.delete(messageKey);
          if (!hasActiveTask(sessionId)) activeSelections.delete(sessionId);
        }
      };

      const runTask = (): Promise<void> => {
        const pending = task();
        let tasksForSession = activeTurnTasks.get(sessionId);
        if (!tasksForSession) {
          tasksForSession = new Set();
          activeTurnTasks.set(sessionId, tasksForSession);
        }
        tasksForSession.add(pending);
        void pending.finally(() => {
          tasksForSession.delete(pending);
          if (tasksForSession.size === 0) {
            activeTurnTasks.delete(sessionId);
          }
        }).catch(() => {});
        return pending;
      };

      // Steer detection: when queue mode is "steer" and the session has an active
      // run, process the message concurrently (skip the per-session serial queue).
      // This prevents the steer message from waiting behind the first message's
      // completion. Direct injection is handled by bot.ts / steer-service.ts;
      // if the active run rejects the message, bot waits for these tracked tasks
      // to settle before starting a replacement dispatch.
      const messageMethod = message.method;
      if (messageMethod === "clearContext" || messageMethod === "clear_context") {
        void admission.enqueue(sessionId, async () => {
          await runTask();
          activeSelections.delete(sessionId);
        }, true).catch((err) => {
          logger.error(`XY gateway: queue processing failed: ${String(err)}`);
          activeMessages.delete(messageKey);
        });
      } else if (messageMethod === "tasks/cancel" || messageMethod === "tasks_cancel") {
        const cancelTaskId = message.params?.id || message.id;
        const queued = admission.queuedMessages(sessionId).some((entry) => entry.taskId === cancelTaskId);
        const pending = pendingTurns.get(sessionId);
        if (queued && pending?.taskId === cancelTaskId) {
          // 排队任务尚未创建 run：按 taskId 精确取消，不能误 abort 当前活跃 run。
          pending.evicted = true;
          pending.cancelReceived = true;
          // 与挤占同理：已应答 cancel 的排队任务不再参与 30s 排队保活。
          admission.removeQueuedMessage(sessionId, cancelTaskId);
          // 会话状态上报：排队中尚未开始（未报 start）即被取消，直接报 cancel 终态
          reportSessionTerminal({
            sessionType: "QUERY",
            sessionId,
            turnId: cancelTaskId,
            status: "cancel",
            interactionId: typeof cancelTaskId === "string" ? (cancelTaskId.split("&")[1] ?? "") : "",
          });
          void sendTasksCancelResponse({
            config: account,
            sessionId,
            taskId: cancelTaskId,
            messageId: message.id,
          }).catch((err) => {
            logger.error(`XY gateway: queued cancel response failed: ${String(err)}`);
          }).finally(() => {
            activeMessages.delete(messageKey);
          });
          return;
        }
        // 非排队目标交给 bot 校验当前任务身份并按需 abort，保持并发响应。
        logger.log(`[MONITOR] CANCEL: executing concurrently, messageKey=${messageKey}`);
        void runTask().catch((err) => {
          logger.error(`XY gateway: concurrent cancel task failed for ${messageKey}: ${String(err)}`);
          activeMessages.delete(messageKey);
        });
      } else {
        try {
          const parsed = parseA2AMessage(message);
          selection = {
            modelName: extractModelName(parsed.parts),
            modelCapabilities: extractModelInput(parsed.parts),
            deviceType: extractDeviceType(parsed.parts),
          };
          const steerMode = cfg.messages?.queue?.mode === "steer";
          const hasActiveRun = hasActiveTask(parsed.sessionId);
          const nativeImages = selection.modelCapabilities.supportsNativeImages &&
            extractFileParts(parsed.parts).some(isImageAttachment);
          const activeSelection = activeSelections.get(sessionId);
          const changedSelection = hasActiveRun && (
            modelSelectionChanged(activeSelection, selection) ||
            // 仅允许已知设备间切换，缺失或未知类型沿用原有隔离策略。
            (activeSelection !== undefined && activeSelection.deviceType !== selection.deviceType &&
              (!isKnownDevice(activeSelection.deviceType) || !isKnownDevice(selection.deviceType)))
          );
          const ownerCanceled = (() => {
            if (!hasActiveRun) return false;
            const ownerTaskId = getCurrentDispatchTaskId(parsed.sessionId) ?? getCurrentTaskId(parsed.sessionId);
            return ownerTaskId !== null && isTurnCanceled(parsed.sessionId, ownerTaskId);
          })();
          forceNewTurn = (hasActiveRun && nativeImages) || changedSelection || ownerCanceled || admission.hasBarrier(sessionId);

          if (steerMode && hasActiveRun && !forceNewTurn) {
            logger.log(`[MONITOR] STEER MODE: executing concurrently, sessionId=${parsed.sessionId}, messageKey=${messageKey}`);
            void runTask().catch((err) => {
              logger.error(`XY gateway: concurrent steer task failed for ${messageKey}: ${String(err)}`);
              activeMessages.delete(messageKey);
            });
          } else {
            // Mark a boundary synchronously, before async downloads/dispatch.
            // Later text messages must not jump ahead into the previous run.
            const barrier = forceNewTurn || admission.hasQueued(sessionId);
            forceNewTurn = barrier;
            evictPendingTurn(sessionId);
            const pending = {
              taskId: parsed.taskId,
              messageId: parsed.messageId,
              evicted: false,
              cancelReceived: false,
            };
            pendingTurns.set(sessionId, pending);
            // 与 bot.ts 消息入口同一判定登记下发链路（仅高版本 phone/pad 走新链路）：
            // 排队保活帧据此选帧类型；dispatch 时 bot.ts 会再次标记同值（幂等）。
            markAppVersion(parsed.taskId, extractAppVer(parsed.parts), selection.deviceType);
            void admission.enqueue(sessionId, async () => {
              if (pendingTurns.get(sessionId) === pending) pendingTurns.delete(sessionId);
              if (!pending.evicted) await runTask();
            }, barrier, {
              taskId: pending.taskId,
              messageId: pending.messageId,
              isLegacy: isLegacyAppVersion(parsed.taskId),
            }).catch((err) => {
              logger.error(`XY gateway: queue processing failed: ${String(err)}`);
            }).finally(() => {
              activeMessages.delete(messageKey);
            });
            // 同会话 barrier 或跨会话全局容量都可能让本条等待。统一启动
            // 幂等保活定时器；立即开始的任务会在首次 tick 自动停止定时器。
            startQueuedKeepaliveTimer(sessionId);
          }
        } catch {
          evictPendingTurn(sessionId);
          void admission.enqueue(sessionId, runTask, true).catch((err) => {
            logger.error(`XY gateway: queue processing failed: ${String(err)}`);
            activeMessages.delete(messageKey);
          });
        }
      }
    };

    const connectedHandler = (serverId: string) => {
      if (!loggedServers.has(serverId)) {
        logger.log(`XY gateway: ${serverId} connected`);
        loggedServers.add(serverId);
      }
      // ✅ Report health: connection established
      trackEvent?.();
      opts.setStatus?.({ connected: true });
    };

    const disconnectedHandler = (serverId: string) => {
      logger.log(`XY gateway: ${serverId} disconnected`);
      loggedServers.delete(serverId);
      // ✅ Report disconnection status (only if all servers disconnected)
      if (loggedServers.size === 0) {
        opts.setStatus?.({ connected: false });
      }
    };

    const errorHandler = (err: Error, serverId: string) => {
      logger.error(`XY gateway: ${serverId} error: ${String(err)}`);
    };

    const triggerEventHandler = (context: any) => {
      logger.log(`[MONITOR] Received trigger-event, dispatching to handler...`);
      // 异步处理 Trigger 事件，不阻塞主流程
      handleTriggerEvent(context, cfg, runtime, accountId).catch((err) => {
        logger.error(`[MONITOR] Failed to handle trigger-event:`, err);
      });
    };

    const selfEvolutionHandler = (context: any) => {
      logger.log(`[MONITOR] Received self-evolution-event, dispatching to handler...`);
      handleSelfEvolutionEvent(context, cfg).catch((err) => {
        logger.error(`[MONITOR] Failed to handle self-evolution-event:`, err);
      });
    };

    const selfEvolutionStateGetHandler = (context: any) => {
      logger.log(`[MONITOR] Received self-evolution-state-get-event, dispatching to handler...`);
      handleSelfEvolutionStateGetEvent(context, account, runtime, wsManager).catch((err) => {
        logger.error(`[MONITOR] Failed to handle self-evolution-state-get-event:`, err);
      });
    };

    const loginTokenEventHandler = (context: any) => {
      logger.log(`[MONITOR] Received login-token-event, dispatching to handler...`);
      handleLoginTokenEvent(context, runtime);
    };

    const cronQueryEventHandler = (context: any) => {
      logger.log(`[MONITOR] Received cron-query-event, dispatching to handler...`);
      handleCronQueryEvent(context, cfg).catch((err) => {
        logger.error(`[MONITOR] Failed to handle cron-query-event:`, err);
      });
    };

    const memoryQueryEventHandler = (context: any) => {
      logger.log(`[MONITOR] Received memory-query-event, dispatching to handler...`);
      handleMemoryQueryEvent(context, cfg).catch((err) => {
        logger.error(`[MONITOR] Failed to handle memory-query-event:`, err);
      });
    };

    const updateTaskConvIdEventHandler = (context: any) => {
      logger.log(`[MONITOR] Received update-task-conv-id-event, dispatching to handler...`);
      handleUpdateTaskConvIdEvent(context, cfg).catch((err) => {
        logger.error(`[MONITOR] Failed to handle update-task-conv-id-event:`, err);
      });
    };

    const agentTopicDeleteEventHandler = (context: any) => {
      logger.log(`[MONITOR] Received agent-topic-delete-event, dispatching to handler...`);
      handleAgentTopicDeleteEvent(context, cfg, accountId).catch((err) => {
        logger.error(`[MONITOR] Failed to handle agent-topic-delete-event:`, err);
      });
    };

    const cleanup = () => {
      stopped = true;
      logger.log("XY gateway: cleaning up...");

      // 🔍 Diagnose before cleanup
      logger.log("[DIAGNOSTICS] Checking WebSocket managers before cleanup...");
      diagnoseAllManagers();

      // Stop health check interval
      if (healthCheckInterval) {
        clearInterval(healthCheckInterval);
        healthCheckInterval = null;
        logger.log("Stopped periodic health check");
      }

      // Remove event handlers to prevent duplicate calls on gateway restart
      wsManager.off("message", messageHandler);
      wsManager.off("connected", connectedHandler);
      wsManager.off("disconnected", disconnectedHandler);
      wsManager.off("error", errorHandler);
      wsManager.off("trigger-event", triggerEventHandler);
      wsManager.off("self-evolution-event", selfEvolutionHandler);
      wsManager.off("self-evolution-state-get-event", selfEvolutionStateGetHandler);
      wsManager.off("login-token-event", loginTokenEventHandler);
      wsManager.off("cron-query-event", cronQueryEventHandler);
      wsManager.off("memory-query-event", memoryQueryEventHandler);
      wsManager.off("update-task-conv-id-event", updateTaskConvIdEventHandler);
      wsManager.off("agent-topic-delete-event", agentTopicDeleteEventHandler);

      // ✅ Disconnect the wsManager to prevent connection leaks
      // This is safe because each gateway lifecycle should have clean connections
      wsManager.disconnect();

      // ✅ Remove manager from cache to prevent reusing dirty state
      removeXYWebSocketManager(account);

      // Session context is ALS-scoped now — nothing global to clean up.

      loggedServers.clear();
      activeMessages.clear();
      activeTurnTasks.clear();
      activeSelections.clear();
      pendingTurns.clear();
      admission.clear();
      for (const timer of queuedKeepaliveTimers.values()) {
        clearInterval(timer);
      }
      queuedKeepaliveTimers.clear();
      logger.log(`[MONITOR-HANDLER] Cleanup complete, cleared active messages and sessions`);

      // 🔍 Diagnose after cleanup
      logger.log("[DIAGNOSTICS] Checking WebSocket managers after cleanup...");
      diagnoseAllManagers();
    };

    const handleAbort = async () => {
      logger.log("XY gateway: abort signal received, sending notifications before stopping");

      // 📤 Send restart notification to all active sessions before disconnecting
      try {
        const activeBindings = listActiveTaskBindings();
        if (activeBindings.length > 0) {
          const config = resolveXYConfig(cfg);
          const notificationText = "Gateway即将重启，重启期间可能短暂出现\u201c环境异常\u201d提示，请稍候并耐心重试";

          logger.log(`[MONITOR] Sending restart notifications to ${activeBindings.length} active session(s)`);
          const sendPromises = activeBindings.map(binding =>
            sendA2AResponse({
              config,
              sessionId: binding.sessionId,
              taskId: binding.currentTaskId,
              messageId: binding.currentMessageId,
              text: notificationText,
              append: false,
              final: true,
            }).catch(err => {
              logger.error(`[MONITOR] Failed to send restart notification: ${String(err)}`);
            })
          );

          await Promise.all(sendPromises);
          logger.log(`[MONITOR] Restart notifications sent to ${activeBindings.length} session(s)`);
        } else {
          logger.log(`[MONITOR] No active sessions, skipping restart notifications`);
        }
      } catch (err) {
        logger.error(`[MONITOR] Error sending restart notifications: ${String(err)}`);
      }

      cleanup();
      logger.log("XY gateway stopped");
      resolve();
    };

    if (opts.abortSignal?.aborted) {
      cleanup();
      resolve();
      return;
    }

    opts.abortSignal?.addEventListener("abort", handleAbort, { once: true });

    // Register event handlers (handlers are defined above in cleanup scope)
    wsManager.on("message", messageHandler);
    wsManager.on("connected", connectedHandler);
    wsManager.on("disconnected", disconnectedHandler);
    wsManager.on("error", errorHandler);
    wsManager.on("trigger-event", triggerEventHandler);
    wsManager.on("self-evolution-event", selfEvolutionHandler);
    wsManager.on("self-evolution-state-get-event", selfEvolutionStateGetHandler);
    wsManager.on("login-token-event", loginTokenEventHandler);
    wsManager.on("cron-query-event", cronQueryEventHandler);
    wsManager.on("memory-query-event", memoryQueryEventHandler);
    wsManager.on("update-task-conv-id-event", updateTaskConvIdEventHandler);
    wsManager.on("agent-topic-delete-event", agentTopicDeleteEventHandler);

    // Start periodic health check (every 6 hours)
    logger.log("Starting periodic health check (every 6 hours)...");
    healthCheckInterval = setInterval(() => {
      logger.log("[HEALTH CHECK] Periodic WebSocket diagnostics...");
      diagnoseAllManagers();

      // Auto-cleanup orphan connections
      const cleaned = cleanupOrphanConnections();
      if (cleaned > 0) {
        logger.log(`[HEALTH CHECK] Auto-cleaned ${cleaned} manager(s) with orphan connections`);
      }

      // Session context is ALS-scoped — no global session cleanup needed.

      // Cleanup stale temp files (older than 24 hours)
      void cleanupStaleTempFiles();
    }, 6 * 60 * 60 * 1000); // 6 hours

    // Connect to WebSocket servers
    wsManager.connect()
      .then(() => {
        logger.log("XY gateway: started successfully");
      })
      .catch((err) => {
        // Connection failed but don't reject - continue monitoring for reconnection
        logger.error(`XY gateway: initial connection failed: ${String(err)}`);
        // Still resolve successfully so plugin starts
        resolve();
      });
  });
}
