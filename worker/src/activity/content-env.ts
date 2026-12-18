export interface ContentEnv {
  readonly PUBLIC_ORIGIN?: string;
  readonly PUBLIC_ORIGIN_ALIAS?: string;
  readonly ACTIVITY: D1Database;
  readonly ACCOUNTS: D1Database;
  readonly ACTIVITY_RAW: R2Bucket;
  readonly CONTENT_KEYRING: string;
  readonly ACTIVITY_INGEST_ENABLED?: string;
  readonly ACCOUNT_HUB?: DurableObjectNamespace;
  readonly PRIVATE_SKILL_CATALOG?: DurableObjectNamespace;
  readonly PRIVATE_SKILLS_ENABLED?: string;
  readonly MCP_SEARCH_PROVIDER_DIAGNOSTICS?: string;
}
