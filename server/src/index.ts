import { config, devMode } from "./config.js";
import { app } from "./web.js";
import { startWorker } from "./agent.js";

app.listen(config.port, () => {
  console.log(`בשמי is running on ${config.baseUrl} (port ${config.port})`);
  if (devMode) console.log("Development mode: emails are printed here instead of being sent.");
  if (!config.agentId) console.log("AGENT_ID is not set yet. Run `npm run setup-agent` first.");
});
startWorker();
