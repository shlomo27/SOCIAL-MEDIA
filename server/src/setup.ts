// Makes sure the agent exists at Anthropic and matches src/agent-def.ts.
// On first start it creates the environment and agent and remembers their ids in the database;
// after a deploy that changed the agent's instructions or tools, it updates the agent.
import Anthropic from "@anthropic-ai/sdk";
import crypto from "node:crypto";
import { config } from "./config.js";
import { getSetting, setSetting } from "./db.js";
import { AGENT_NAME, MODEL, SYSTEM, TOOLS } from "./agent-def.js";

export async function ensureAgent(client = new Anthropic()) {
  let environmentId = config.environmentId || getSetting("environment_id");
  if (!environmentId) {
    // The agent only uses web search/fetch and our own tools, so its container holds no secrets.
    // Companies' websites can't be listed in advance, so networking is unrestricted.
    const env = await client.beta.environments.create({
      name: "beshmi",
      config: { type: "cloud", networking: { type: "unrestricted" } },
    });
    environmentId = env.id;
    setSetting("environment_id", environmentId);
    console.log(`Created environment ${environmentId}`);
  }

  const body = { name: AGENT_NAME, model: MODEL, system: SYSTEM, tools: TOOLS };
  const hash = crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex");
  let agentId = config.agentId || getSetting("agent_id");
  if (!agentId) {
    const agent = await client.beta.agents.create(body);
    agentId = agent.id;
    setSetting("agent_id", agentId);
    setSetting("agent_hash", hash);
    console.log(`Created agent ${agentId}`);
  } else if (getSetting("agent_hash") !== hash) {
    const agent = await client.beta.agents.update(agentId, body);
    setSetting("agent_hash", hash);
    console.log(`Updated agent ${agentId} to version ${agent.version}`);
  }

  config.environmentId = environmentId;
  config.agentId = agentId;
}
