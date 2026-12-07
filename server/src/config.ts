// All settings come from environment variables (see .env.example).
function env(name: string, fallback?: string): string {
  const v = process.env[name];
  if (v !== undefined && v !== "") return v;
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing environment variable ${name}. See .env.example.`);
}

export const config = {
  port: Number(env("PORT", "3000")),
  /** Public address of this server, e.g. https://beshmi.co.il (used in login links). */
  baseUrl: env("BASE_URL", "http://localhost:3000").replace(/\/$/, ""),
  dbPath: env("DB_PATH", "./data/beshmi.db"),

  /** Created once by `npm run setup-agent`. */
  agentId: process.env.AGENT_ID || "",
  environmentId: process.env.ENVIRONMENT_ID || "",
  /** Hard spending cap per case, in US cents ("500" = $5). */
  caseBudgetCents: env("CASE_BUDGET_CENTS", "500"),

  /** Domain that sends and receives case email, e.g. mail.beshmi.co.il */
  mailDomain: env("MAIL_DOMAIN", "localhost"),
  /** Postmark server token. Empty = development mode: emails are printed to the console. */
  postmarkToken: process.env.POSTMARK_TOKEN || "",
  /** Shared secret appended to the inbound-email webhook URL. */
  inboundSecret: env("INBOUND_SECRET", "dev-secret"),

  /** Limits that keep the agent from flooding a company. */
  maxEmailsPerCasePerDay: Number(env("MAX_EMAILS_PER_CASE_PER_DAY", "4")),
  pollSeconds: Number(env("POLL_SECONDS", "8")),
};

export const devMode = !config.postmarkToken;
