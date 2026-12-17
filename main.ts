// Entrypoint for Pump.fun Paper Trading Sprint (agent-fun/replay/v2).
// Runs natively under Node 22 (`node /bot/main.ts`) with zero external dependencies.

import { runBot } from './vendor/makefun-bot.ts';
import { CohortConvexitySprintStrategy } from './strategy.ts';

await runBot(new CohortConvexitySprintStrategy());
