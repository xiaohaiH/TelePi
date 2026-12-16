import { createBot, registerCommands } from "./bot.js";
import { HealthMonitor, healthDirectory } from "./health.js";
import { loadConfig } from "./config.js";
import { isEntrypoint } from "./entrypoint.js";
import { configureHttpRuntime } from "./http-runtime.js";
import { PiSessionRegistry } from "./pi-session.js";
import { createRestartController, type RestartController } from "./bot/restart.js";

const MAX_RESTART_ATTEMPTS = 5;
const RESTART_DELAY_MS = 3000;

export async function startBot(): Promise<void> {
  configureHttpRuntime();
  const health = new HealthMonitor(healthDirectory());
  await health.start();

  let sessionRegistry: PiSessionRegistry | undefined;
  let bot: ReturnType<typeof createBot> | undefined;
  let shuttingDown = false;
  let restartAttempts = 0;
  let restart: RestartController;

  try {
    const config = loadConfig();
    sessionRegistry = await PiSessionRegistry.create(config);
    restart = createRestartController({
      allowedUserIds: config.telegramAllowedUserIdSet,
      restart: () => {
        // 先让当前回调结束, 再停止轮询和释放会话, 最后由 PM2 拉起新进程
        setTimeout(() => {
          shutdown("SIGTERM");
          setTimeout(() => process.exit(0), 750);
        }, 100);
      },
    });
    bot = createBot(config, sessionRegistry, restart, health);
    await registerCommands(bot, config.telegramAllowedUserIds);

    console.log("TelePi running");
    console.log(`Default workspace: ${config.workspace}`);
    if (config.piSessionPath) {
      console.log(`Bootstrap session: ${config.piSessionPath}`);
    }
  } catch (error) {
    health.setState("failed");
    await health.close();
    sessionRegistry?.dispose();
    throw error;
  }

  const disposeSessions = () => {
    sessionRegistry?.dispose();
    sessionRegistry = undefined;
  };

  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    health.setState("stopping");

    console.log(`Received ${signal}, shutting down TelePi...`);
    bot?.stop();

    setTimeout(() => {
      disposeSessions();
      console.log("TelePi stopped.");
    }, 500);
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  async function startPolling(): Promise<void> {
    try {
      await bot!.start({
        drop_pending_updates: true,
        onStart: async () => {
          health.setState("polling");
          restartAttempts = 0;
          await restart.notifyReady(bot!.api, bot!.botInfo.id);
        },
      });
    } catch (error) {
      if (shuttingDown) {
        return;
      }

      const message = error instanceof Error ? error.message : String(error);
      const is409 = message.includes("409") || message.includes("Conflict");

      if (is409 && restartAttempts < MAX_RESTART_ATTEMPTS) {
        restartAttempts++;
        console.warn(`Polling error (attempt ${restartAttempts}/${MAX_RESTART_ATTEMPTS}): ${message}`);
        console.warn(`Restarting polling in ${RESTART_DELAY_MS / 1000}s...`);
        await new Promise((resolve) => setTimeout(resolve, RESTART_DELAY_MS));
        return startPolling();
      }

      health.setState("failed");
      disposeSessions();
      throw error;
    }
  }

  try {
    await startPolling();
  } finally {
    if (!shuttingDown) {
      disposeSessions();
    }
    await health.close();
  }
}

async function runMain(): Promise<void> {
  try {
    await startBot();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Failed to start TelePi: ${message}`);
    process.exit(1);
  }
}

if (isEntrypoint(import.meta.url)) {
  await runMain();
}
