import { config, devMode } from "./config.js";
import { app } from "./web.js";
import { startWorker } from "./agent.js";
import { ensureAgent } from "./setup.js";

app.listen(config.port, () => {
  console.log(`בשמי is running on ${config.baseUrl} (port ${config.port})`);
  if (devMode) console.log("Development mode: emails are printed here instead of being sent.");
  if (devMode && !config.allowedEmails.length && !config.baseUrl.includes("localhost"))
    console.warn("WARNING: development mode on a public address lets anyone log in as anyone. Set ALLOWED_EMAILS.");
});

ensureAgent()
  .then(startWorker)
  .catch((e) => {
    console.error("Could not set up the agent at Anthropic (check ANTHROPIC_API_KEY):", e);
    process.exit(1);
  });
