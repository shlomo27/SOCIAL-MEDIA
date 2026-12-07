// Checks that the agent is created once, remembered, and updated only when its definition changes.
process.env.DB_PATH = "./data/setup-test.db";
process.env.AGENT_ID = "";
process.env.ENVIRONMENT_ID = "";
const fs = await import("node:fs");
fs.rmSync("./data/setup-test.db", { force: true });
const { ensureAgent } = await import("../src/setup.js");
const { config } = await import("../src/config.js");
const { setSetting } = await import("../src/db.js");
const calls: string[] = [];
const fake = {
  beta: {
    environments: { create: async () => (calls.push("env"), { id: "env_1" }) },
    agents: {
      create: async () => (calls.push("create"), { id: "agent_1", version: 1 }),
      update: async () => (calls.push("update"), { id: "agent_1", version: 2 }),
    },
  },
} as any;
function check(ok: boolean, msg: string) {
  if (!ok) { console.error("FAIL:", msg, calls); process.exit(1); }
  console.log("ok:", msg);
}
await ensureAgent(fake);
check(calls.join() === "env,create" && config.agentId === "agent_1" && config.environmentId === "env_1", "first start creates environment and agent");
config.agentId = ""; config.environmentId = "";
await ensureAgent(fake);
check(calls.join() === "env,create" && config.agentId === "agent_1", "restart reuses saved ids");
setSetting("agent_hash", "old");
await ensureAgent(fake);
check(calls.join() === "env,create,update", "changed definition updates the agent");
fs.rmSync("./data/setup-test.db", { force: true });
console.log("all good");
