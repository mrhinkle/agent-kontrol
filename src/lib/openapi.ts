import packageJson from "../../package.json";
import { API_ERRORS } from "@/lib/api-error";
import { LABEL_MAX } from "@/lib/credentials";
import {
  DEFAULT_REQUESTS_PER_DAY,
  DEFAULT_REQUESTS_PER_MINUTE,
  RATE_LIMIT_MAX,
  RATE_LIMIT_MIN,
} from "@/lib/credential-limits";
import { DECISION_STATUSES, LIST_SHAPES, LIST_STATUSES } from "@/lib/decisions";
import { PROGRESS_INGEST_KINDS } from "@/lib/progress-store";
import { WINDOWS } from "@/lib/progress-config";
import { MAX_OWNERS } from "@/lib/owner-validation";
import { MAX_REPOS } from "@/lib/repo-validation";
import { SCOPES } from "@/lib/scopes";
import { INGEST_KINDS } from "@/lib/store";
import { TASK_STATUSES } from "@/lib/types";
import { USAGE_SOURCES } from "@/lib/usage-types";
import { USAGE_WINDOWS } from "@/lib/usage-window";
import { ACTIVITY_LIST, LIST_MAX } from "./list-params";
import { RUNTIMES } from "./skills/types";
import { WATCH_STATUSES } from "./watch";
import { WATCH_SOURCES } from "./watch-sources";
import { GH_ACCEPTED_EVENTS, GH_WEBHOOK_BODY_MAX_BYTES } from "./gh-events";
import { CONSUMER_ID, STREAM_FRAME_MAX, STREAM_HEARTBEAT_MS, STREAM_LIFETIME_MS } from "./events-stream";
import { PR_BLOCKER_KINDS, PR_EVIDENCE_GAPS } from "./pr-blockers";
import { CITATION_MAX, PRINCIPAL_KINDS, PRS_MAX, QUEUE_CLASSIFICATIONS, REASON_MAX, REFS_MAX, SWEEP_OBSERVATION_KINDS } from "./sweep-evidence";
import { DEFAULT_SILENCE_HOURS, DEFAULT_STALE_MINUTES, RETENTION_DAYS, SWEEP_CONDITIONS } from "./sweep-logic";

/**
 * OpenAPI 3.1 for the documented REST routes.
 *
 * Request fields come from the same constants and interfaces the handlers
 * use (scopes, repo limit, task statuses, decision statuses and list shapes,
 * ingest kinds, usage sources, error codes). Routes that only check
 * "present" still accept a wider string than the documented enum; the enum
 * is the contract in docs/API.md.
 *
 * MCP tool names are not listed here. They stay in docs/MCP.md.
 */

/** Keys of API_ERRORS, plus the scope denial that src/lib/scopes.ts returns. */
const ERROR_CODES = [...new Set([...Object.keys(API_ERRORS), "insufficient_scope"])];

type Json = Record<string, unknown>;

/** The nine names list_activity and GET /api/activity return. fields= may omit some. */
const ACTIVITY_ITEM_PROPERTIES: Json = Object.fromEntries(
  ACTIVITY_LIST.allow.map((name) => {
    if (name === "id") return [name, { type: "integer" }];
    if (name === "created_at") return [name, { type: "string", format: "date-time" }];
    if (name === "detail") return [name, { type: ["object", "null"], additionalProperties: true }];
    return [name, { type: ["string", "null"] }];
  }),
);

const INGEST_PLATFORMS = [
  "claude-code",
  "cowork-cloud",
  "chatgpt-work",
  "codex",
  "hermes",
  "other",
] as const;

const TASK_PLATFORMS = ["claude-code", "codex", "grok", "hermes", "cowork-cloud", "any"] as const;
const REVIEWER_PLATFORMS = ["claude-code", "codex", "grok"] as const;

function ref(name: string): Json {
  return { $ref: `#/components/schemas/${name}` };
}

function jsonResponse(description: string, schema: Json): Json {
  return { description, content: { "application/json": { schema } } };
}

function textResponse(description: string): Json {
  return { description, content: { "text/plain": { schema: { type: "string" } } } };
}

function query(name: string, schema: Json, description: string, opts?: { required?: boolean }): Json {
  return { name, in: "query", required: opts?.required === true, schema, description };
}

function listLimit(defaultLimit: number): Json {
  return { type: "integer", minimum: 1, maximum: LIST_MAX, default: defaultLimit };
}

const listCursor = query(
  "cursor",
  { type: "string" },
  "Opaque keyset cursor from next_cursor. A tampered or mismatched cursor is 400 validation_failed. It does not restart at the first page.",
);

const listFields = query(
  "fields",
  { type: "string" },
  "Comma-separated allowlisted names. The id is always returned (trace_id on traces). An unknown name, an empty name, or text that is not an allowlisted name is 400. Omitted returns the same columns as before. Names are not read from the database as SQL.",
);

function listLimitParam(defaultLimit: number): Json {
  return query(
    "limit",
    listLimit(defaultLimit),
    `Maximum rows, from 1 to ${LIST_MAX}. Default ${defaultLimit}. Above ${LIST_MAX}, zero, a negative, or a non-integer is 400. Passing limit or cursor adds next_cursor. Omitting both leaves the body without that field.`,
  );
}

const nextCursor: Json = {
  type: ["string", "null"],
  description:
    "Present only when the request passed limit or cursor. Null when there is no further page. Opaque; send it back as cursor.",
};

function pathParam(name: string, description: string, schema: Json = { type: "string" }): Json {
  return { name, in: "path", required: true, schema, description };
}

const idempotencyHeader: Json = {
  name: "Idempotency-Key",
  in: "header",
  required: false,
  schema: { type: "string", maxLength: 200 },
  description:
    "Optional. A blank value is the same as omitting the header. 1 to 200 characters and no control characters; anything else is 400 validation_failed. The same key, the same actor, the same route, and the same body return the original result for 24 hours and do not insert a second row. After 24 hours the same key starts a new write. A different body is 409 idempotency_conflict and is not retryable. While the first request is inside its 30 second lease, the same body is 409 idempotency_conflict with retryable true, a Retry-After header, and retry_after in the body. The key is scoped by actor and route.",
};

const idempotencyConflict: Json = jsonResponse(
  "This Idempotency-Key was reused. code is idempotency_conflict. A different body is not retryable. The same body during the 30 second lease is retryable and includes Retry-After and retry_after.",
  ref("Error"),
);

function body(schema: Json): Json {
  return { required: true, content: { "application/json": { schema } } };
}

const cookieOrBearer = [{ cookieAuth: [] }, { bearerAuth: [] }];
const bearerOnly = [{ bearerAuth: [] }];
const sessionOnly = [{ cookieAuth: [] }];
/** Dashboard session or MC_TOKEN. Not the generic bearer that accepts an agent credential. */
const operatorSessionOrMcToken = [{ cookieAuth: [] }, { mcToken: [] }];

/** GET and PUT /api/usage/hidden-cards answer the same shape. */
const hiddenUsageCards: Json = {
  type: "object",
  required: ["hidden", "demo"],
  additionalProperties: false,
  properties: {
    hidden: { type: "array", items: { type: "string" }, description: "Hidden card keys, sorted." },
    demo: { type: "boolean", description: "True when no database is connected and the list is kept in memory." },
  },
};

/** Server-set. A request body cannot write these. */
const actorType: Json = {
  type: ["string", "null"],
  enum: ["human", "agent", null],
  description:
    "Set by the server from the authenticated credential. human for a dashboard session (actor_id operator). agent for an agent credential, MC_TOKEN (actor_id mc-token), or an OAuth client. Null on older rows, and null when MC_DASHBOARD_PASSWORD is unset and the request presented no credential.",
};

const actorId: Json = {
  type: ["string", "null"],
  description:
    "Credential id, mc-token, the OAuth client id, or operator. Null in the same cases as actor_type.",
};

const dryRunFlag: Json = {
  type: "boolean",
  description:
    "When true, return what would change and write nothing. Omitted or false applies the write. Any other JSON type is 400 and writes nothing.",
};

const expectedRevision: Json = {
  type: "string",
  minLength: 1,
  maxLength: 200,
  description:
    "Optional token from the dry-run preview. For a memory row or a task it is the md5 of the whole row, computed in SQL on that same read. A memory key with no row uses the literal absent. When it no longer matches, the route answers 409 stale_write with current_revision and writes nothing. Omit it to keep the previous unconditional write. An empty string, a non-string, or a value longer than 200 characters is 400 and writes nothing.",
};

const staleWrite: Json = jsonResponse(
  "expected_revision does not match the current row. error and code are stale_write. current_revision is the token a new preview would return. Nothing was written.",
  {
    allOf: [
      ref("Error"),
      {
        type: "object",
        required: ["current_revision"],
        properties: {
          error: { type: "string", const: "stale_write" },
          code: { type: "string", const: "stale_write" },
          current_revision: { type: "string" },
        },
      },
    ],
  },
);

const discoveryListedRepo: Json = {
  type: "object",
  required: ["name", "isArchived", "isFork"],
  properties: {
    name: { type: "string" },
    pushedAt: { type: ["string", "null"], format: "date-time" },
    isArchived: { type: "boolean" },
    isFork: { type: "boolean" },
  },
};

const flatErrors: Json = {
  "400": jsonResponse("The body is not JSON, a required field is missing, or a field failed validation.", ref("Error")),
  "401": jsonResponse("The credential is missing or not valid.", ref("Error")),
  "403": jsonResponse("An agent credential does not have the scope for this route.", ref("Error")),
  "500": jsonResponse("The handler failed. The body is internal_error and does not include the exception text.", ref("Error")),
};

function operation(spec: Json): Json {
  return spec;
}

export function openApiDocument(): Json {
  return {
    openapi: "3.1.0",
    info: {
      title: "Agent Kontrol",
      version: packageJson.version,
      summary: "REST API for the Agent Kontrol fleet dashboard.",
      description:
        "Documented routes from docs/API.md. Authentication is a dashboard session cookie, an MC_TOKEN bearer, or an agent credential whose scope covers the route. The MCP tool list is in docs/MCP.md, not in this document.",
    },
    servers: [{ url: "/" }],
    tags: [
      { name: "fleet" },
      { name: "tasks" },
      { name: "decisions" },
      { name: "messages" },
      { name: "memory" },
      { name: "progress" },
      { name: "settings" },
      { name: "usage" },
      { name: "traces" },
      { name: "activity" },
      { name: "skills" },
      { name: "auth" },
      { name: "mcp" },
      { name: "watch" },
      { name: "webhooks" },
      { name: "events" },
      { name: "sweep" },
    ],
    components: {
      securitySchemes: {
        cookieAuth: { type: "apiKey", in: "cookie", name: "mc_auth" },
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description:
            "MC_TOKEN, an akc_ agent credential, or an OAuth access token on the MCP transport. An akc_ credential has a request quota: requests per minute and per UTC day (defaults 60 and 10000). Each authorized request counts once. Over a limit is 429 rate_limited with retryable true, a Retry-After header in seconds, and retry_after, window, and limit in the body. MC_TOKEN, OAuth, and the dashboard session are not metered.",
        },
        mcToken: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "MC_TOKEN",
          description: "Operator MC_TOKEN. An agent credential and an OAuth access token are not accepted on operations that use this scheme.",
        },
        githubWebhookSignature: {
          type: "apiKey",
          in: "header",
          name: "X-Hub-Signature-256",
          description:
            "sha256= followed by 64 lowercase hex characters: the HMAC SHA-256 of the exact request body bytes, keyed with MC_GITHUB_WEBHOOK_SECRET. Compared in constant time. A session cookie, MC_TOKEN, an agent credential, and an OAuth token are not accepted in its place.",
        },
        agentCredential: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "akc_",
          description:
            "Per-agent akc_ credential. MC_TOKEN, the dashboard session, an OAuth access token, and a dev-open caller are not accepted on operations that use this scheme. Each authorized request counts against the credential's per-minute and per-UTC-day quota; over a limit is 429 rate_limited with Retry-After.",
        },
      },
      schemas: {
        StreamError: {
          type: "object",
          required: ["error"],
          properties: { error: { type: "string" } },
          description: "Stream-specific failures contain error. Authentication and quota failures may include the standard error fields too. SSE control data also includes code, cause, fix, and retryable. error stays required.",
        },
        Error: {
          type: "object",
          required: ["error", "code", "fix", "retryable"],
          properties: {
            error: { type: "string" },
            code: {
              type: "string",
              enum: ERROR_CODES,
              description:
                "Keys of API_ERRORS in src/lib/api-error.ts. insufficient_scope is the additional code src/lib/scopes.ts returns when an agent credential cannot call the route.",
            },
            fix: { type: "string" },
            retryable: { type: "boolean" },
            fields: { type: "object", additionalProperties: { type: "string" } },
          },
        },
        ErrorMessage: {
          type: "object",
          required: ["error"],
          properties: { error: { type: "string" } },
        },
        BriefAlert: {
          type: "object",
          required: ["key", "kind", "condition", "sent", "last_sent_at", "summary"],
          properties: {
            key: { type: "string" },
            kind: { type: "string", enum: ["coordinator_silent", "zero_merge", "decision_age"] },
            condition: { type: "string", enum: ["firing", "clear", "unknown"] },
            sent: {
              type: ["boolean", "null"],
              description: "True when a latch is active. False when the table was read and this key is not latched. Null when the latch table could not be read.",
            },
            last_sent_at: { type: ["string", "null"], format: "date-time" },
            summary: { type: "string" },
          },
        },
        BriefAlerts: {
          type: "object",
          required: ["enabled", "delivery", "generated_at", "sent_count", "alerts"],
          properties: {
            enabled: { type: "boolean" },
            delivery: { type: "string", enum: ["read", "disabled", "live"] },
            generated_at: { type: "string", format: "date-time" },
            sent_count: { type: "integer" },
            alerts: { type: "array", items: ref("BriefAlert") },
            latches: { type: "string", enum: ["ok", "unknown"] },
            failures: {
              type: "array",
              items: {
                type: "object",
                required: ["step"],
                properties: {
                  step: { type: "string", enum: ["latches", "claim", "clear", "message", "restore"] },
                  key: { type: "string" },
                },
              },
            },
            note: { type: "string" },
          },
        },
        ReportInput: {
          type: "object",
          required: ["agent_id", "kind"],
          properties: {
            agent_id: { type: "string" },
            kind: { type: "string", enum: [...INGEST_KINDS] },
            platform: { type: "string", enum: [...INGEST_PLATFORMS] },
            machine: { type: "string" },
            display_name: { type: "string" },
            session_id: { type: "string" },
            title: { type: "string" },
            detail: { type: "object", additionalProperties: true },
            project: { type: "string" },
            summary: { type: "string" },
            status: { type: "string" },
          },
        },
        SweepIngest: {
          type: "object",
          required: ["agent_id", "kind", "observation"],
          description: "A trusted sweeper observation on POST /api/ingest. Only the legacy MC_TOKEN may send one. principal_kind and principal_id come from authentication, never from the body.",
          properties: {
            agent_id: { type: "string", description: "Reporter label for the audit trail. Not a credential and not provenance." },
            kind: { type: "string", enum: [...SWEEP_OBSERVATION_KINDS] },
            observation: {
              oneOf: [ref("SweepSchedulerObservation"), ref("SweepQueueObservation"), ref("SweepPrSnapshotObservation")],
            },
          },
        },
        SweepSchedulerObservation: {
          type: "object",
          additionalProperties: false,
          required: ["source", "job_id", "state", "transition", "observed_at"],
          description: "kind sweep.scheduler_job. transition is the source's monotonic transition id for this job. A lower transition is audited and ignored. The same transition refreshes: a non-null field adds or replaces, an omitted or null field keeps the stored value, and a different state is 409. A higher transition starts fresh fields; a paused-to-active one is a resume whose decision must be its own citation.",
          properties: {
            source: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,63}$" },
            job_id: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,63}$" },
            state: { type: "string", enum: ["active", "paused"] },
            transition: { type: "integer", minimum: 1 },
            paused_at: { type: ["string", "null"], format: "date-time", description: "Paused observations only." },
            paused_reason: { type: ["string", "null"], maxLength: REASON_MAX, description: "Paused observations only." },
            until: { type: ["string", "null"], format: "date-time", description: "Paused observations only. Expiry is never inferred from paused_at." },
            decision: { type: ["string", "null"], maxLength: CITATION_MAX, description: "Citation for this transition: decision:<id>, owner/name#<n>, an https URL, or doc:<path>. Syntax only; not proof of approval." },
            observed_at: { type: "string", format: "date-time", description: "Source instant. Stored as a fact; the database clock decides freshness and expiry." },
            stale_after_minutes: { type: "integer", minimum: 5, maximum: 1440, default: DEFAULT_STALE_MINUTES },
          },
        },
        SweepQueueObservation: {
          type: "object",
          additionalProperties: false,
          required: ["source", "queue", "classification", "seq", "observed_at", "complete"],
          description: "kind sweep.queue. issue_dispatch: ready is open issues labelled dispatch-ready and not blocked; raw is open issues with neither label. pr_review: ready is open non-draft PRs waiting on review; raw is every open PR. complete false is unknown, never zero. A seq at or below the stored one is audited and ignored.",
          properties: {
            source: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,63}$" },
            queue: { type: "string", maxLength: 128, description: "Stored lowercase, e.g. issues:owner/name." },
            classification: { type: "string", enum: [...QUEUE_CLASSIFICATIONS] },
            repo: { type: ["string", "null"] },
            seq: { type: "integer", minimum: 1 },
            observed_at: { type: "string", format: "date-time" },
            complete: { type: "boolean" },
            error: { type: ["string", "null"], maxLength: 300 },
            ready: ref("SweepQueueCount"),
            raw: ref("SweepQueueCount"),
            stale_after_minutes: { type: "integer", minimum: 5, maximum: 1440, default: DEFAULT_STALE_MINUTES },
            ready_items: {
              type: "array",
              maxItems: REFS_MAX,
              description: "Required on every pr_review observation and refused on issue_dispatch. Exactly the PRs in ready.refs (#<number>, numeric order), each with the head it was ready at. An incomplete pr_review observation sends [].",
              items: ref("SweepReadyItem"),
            },
          },
        },
        SweepReadyItem: {
          type: "object",
          additionalProperties: false,
          required: ["number", "head_sha"],
          properties: {
            number: { type: "integer", minimum: 1 },
            head_sha: { type: "string", pattern: "^(?:[0-9a-f]{40}|[0-9a-f]{64})$" },
          },
        },
        SweepPrReviewQueueRow: {
          type: "object",
          additionalProperties: false,
          required: ["queue", "repo", "complete", "error", "observed_at", "received_at", "stale", "age_minutes", "stale_after_minutes", "ready", "raw", "ready_items"],
          description: "The current sweep_queues projection row for one pr_review queue id. ready, raw, and ready_items are null when the observation is incomplete, stale, written before ready_items existed (error missing ready_items, complete false), or malformed: an unmeasured queue is never a zero.",
          properties: {
            queue: { type: "string" },
            repo: { type: ["string", "null"] },
            complete: { type: "boolean" },
            error: { type: ["string", "null"], maxLength: 300, description: "The observation's error; stale observation when a complete row is stale; missing ready_items for a legacy row." },
            observed_at: { type: ["string", "null"], format: "date-time" },
            received_at: { type: "string", format: "date-time", description: "Database receipt time of the applied observation." },
            stale: { type: "boolean", description: "True only when database time minus received_at, unrounded, is greater than stale_after_minutes." },
            age_minutes: { type: "integer", minimum: 0, description: "floor(max(0, database time - received_at) / 60 s), from the same instant as stale." },
            stale_after_minutes: { type: "integer", minimum: 5, maximum: 1440 },
            ready: {
              type: ["object", "null"],
              additionalProperties: false,
              required: ["count", "refs"],
              properties: {
                count: { type: "integer", minimum: 0 },
                refs: { type: "array", maxItems: REFS_MAX, items: { type: "string" } },
              },
            },
            raw: {
              type: ["object", "null"],
              additionalProperties: false,
              required: ["count"],
              properties: { count: { type: "integer", minimum: 0 } },
            },
            ready_items: {
              type: ["array", "null"],
              maxItems: REFS_MAX,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["number", "head_sha", "green_since"],
                properties: {
                  number: { type: "integer", minimum: 1 },
                  head_sha: { type: "string", description: "Copied from the persisted observation, never derived from the PR number." },
                  green_since: { type: ["string", "null"], format: "date-time", description: "From the open sweep_prs row whose repo, number, and stored head match this item; otherwise null." },
                },
              },
            },
          },
        },
        PrBlockerModel: {
          type: "object",
          additionalProperties: false,
          required: ["generated_at", "verdict_feed", "repos", "prs"],
          description: "The PR-blocker read model (#226). It reports blockers and missing evidence; it makes no merge decision.",
          properties: {
            generated_at: { type: "string", format: "date-time", description: "The database instant freshness was judged at." },
            verdict_feed: { type: "string", enum: ["present", "missing"], description: "missing: no review verdict is stored, so no record reports approved or changes_requested." },
            repos: { type: "array", items: ref("PrBlockerRepoCoverage"), description: "One per board-eligible repository (not gone, hidden, or owner-excluded unless pinned), by lowercased name." },
            prs: { type: "array", items: ref("PrBlockerRecord"), description: "By lowercased repository, then number." },
          },
        },
        PrBlockerRepoCoverage: {
          type: "object",
          additionalProperties: false,
          required: ["repo", "coverage", "source", "observed_at", "received_at", "error", "open_prs", "known_prs", "review_queue"],
          properties: {
            repo: { type: "string" },
            coverage: { type: "string", enum: ["complete", "stale", "partial", "missing"], description: "complete: the newest snapshot is whole and fresh. stale: whole, past stale_after_minutes. partial: the newest collection failed or the read was truncated. missing: no snapshot was ever stored." },
            source: { type: ["string", "null"] },
            observed_at: { type: ["string", "null"], format: "date-time" },
            received_at: { type: ["string", "null"], format: "date-time" },
            error: { type: ["string", "null"], maxLength: 300 },
            open_prs: { type: ["integer", "null"], minimum: 0, description: "The proven open count. null unless coverage is complete; 0 is an empty repository." },
            known_prs: { type: "integer", minimum: 0, description: "Records listed, possibly from an older snapshot." },
            review_queue: { type: "string", enum: ["complete", "capped", "stale", "partial", "missing"], description: "capped: the ready list holds fewer PRs than its count, so a PR outside it is not proven absent." },
          },
        },
        PrBlockerRecord: {
          type: "object",
          additionalProperties: false,
          required: ["key", "repo", "number", "title", "url", "head_sha", "draft", "checks", "conflicts", "review", "state", "blockers", "missing", "evidence"],
          properties: {
            key: { type: "string", description: "<owner/name, lowercased>#<number>." },
            repo: { type: "string" },
            number: { type: "integer", minimum: 1 },
            title: { type: ["string", "null"] },
            url: { type: ["string", "null"] },
            head_sha: { type: ["string", "null"] },
            draft: { type: ["boolean", "null"] },
            checks: {
              type: "object",
              additionalProperties: false,
              required: ["state", "head_sha"],
              properties: {
                state: { type: "string", enum: ["success", "pending", "failure", "unknown"], description: "At the current head. A rollup taken at another head is unknown." },
                head_sha: { type: ["string", "null"], description: "The head the stored rollup was taken at." },
              },
            },
            conflicts: { type: "string", enum: ["conflicting", "clean", "unknown"] },
            review: {
              type: "object",
              additionalProperties: false,
              required: ["state", "head_sha", "queued", "source"],
              properties: {
                state: { type: "string", enum: ["approved", "changes_requested", "started", "outdated", "none", "unknown"], description: "started is a review start at the current head, not a verdict. outdated: the only review evidence is on another head." },
                head_sha: { type: ["string", "null"], description: "The head the review evidence is on." },
                queued: { type: ["boolean", "null"], description: "In a pr_review ready list at the current head. null when absence is not proven. Never evidence of approval." },
                source: { type: ["string", "null"] },
              },
            },
            state: { type: "string", enum: ["blocked", "no_known_blockers", "unknown"], description: "unknown when coverage is not complete, or when nothing blocks and evidence is missing." },
            blockers: { type: "array", items: { type: "string", enum: [...PR_BLOCKER_KINDS] }, description: "Every blocker at once. Last known when coverage is stale or partial." },
            missing: { type: "array", items: { type: "string", enum: [...PR_EVIDENCE_GAPS] }, description: "Evidence that was not measured. Never read as no blocker." },
            evidence: {
              type: "object",
              additionalProperties: false,
              required: ["source", "coverage", "observed_at", "received_at"],
              properties: {
                source: { type: ["string", "null"] },
                coverage: { type: "string", enum: ["complete", "stale", "partial", "missing"] },
                observed_at: { type: ["string", "null"], format: "date-time", description: "null when the repository's newest snapshot did not write this row." },
                received_at: { type: ["string", "null"], format: "date-time", description: "Database receipt time of the snapshot that wrote this row." },
              },
            },
          },
        },
        SweepQueueCount: {
          type: "object",
          additionalProperties: false,
          required: ["count"],
          properties: {
            count: { type: "integer", minimum: 0 },
            refs: { type: "array", maxItems: REFS_MAX, items: { type: "string", maxLength: 200 } },
          },
        },
        SweepPrSnapshotObservation: {
          type: "object",
          additionalProperties: false,
          required: ["source", "repo", "seq", "observed_at", "complete"],
          description: `kind sweep.pr_snapshot. Every open PR in one repository. complete true means the list is the whole open set (at most ${PRS_MAX}); an open PR it omits is closed. complete false records the failure and makes every PR in the repository unknown.`,
          properties: {
            source: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,63}$" },
            repo: { type: "string", description: "owner/name. Compared case-insensitively." },
            seq: { type: "integer", minimum: 1 },
            observed_at: { type: "string", format: "date-time" },
            complete: { type: "boolean" },
            error: { type: ["string", "null"], maxLength: 300 },
            stale_after_minutes: { type: "integer", minimum: 5, maximum: 1440, default: DEFAULT_STALE_MINUTES },
            prs: {
              type: "array",
              maxItems: PRS_MAX,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["number", "draft", "opened_at", "mergeable", "head_sha"],
                properties: {
                  number: { type: "integer", minimum: 1 },
                  title: { type: "string", maxLength: 200 },
                  url: { type: "string", maxLength: 300 },
                  draft: { type: "boolean" },
                  opened_at: { type: "string", format: "date-time" },
                  mergeable: { type: "string", enum: ["mergeable", "conflicting", "unknown"] },
                  head_sha: { type: "string", pattern: "^(?:[0-9a-f]{40}|[0-9a-f]{64})$" },
                  required_checks: {
                    type: ["object", "null"],
                    additionalProperties: false,
                    required: ["state"],
                    description: "Rollup of the required checks at head_sha. unknown when the required set is not known.",
                    properties: {
                      state: { type: "string", enum: ["success", "pending", "failure", "unknown"] },
                      head_sha: { type: "string" },
                    },
                  },
                  review: {
                    type: ["object", "null"],
                    additionalProperties: false,
                    required: ["started"],
                    properties: {
                      started: { type: "boolean" },
                      head_sha: { type: "string", description: "The head the latest review started on. Counts only when it equals head_sha." },
                    },
                  },
                },
              },
            },
          },
        },
        SweepConsumer: {
          type: "object",
          additionalProperties: false,
          required: ["id", "agent_ids", "reporters", "queue"],
          properties: {
            id: { type: "string", pattern: "^[a-z0-9][a-z0-9._-]{0,63}$" },
            agent_ids: { type: "array", minItems: 1, maxItems: 20, items: { type: "string" }, description: "Agent id slugs as report() stores them." },
            reporters: {
              type: "array",
              minItems: 1,
              maxItems: 20,
              description: "Authenticated principals whose session_end, milestone, or status events prove liveness. An agent_id alone proves nothing; events with no recorded principal are unmeasured.",
              items: {
                type: "object",
                additionalProperties: false,
                required: ["kind", "id"],
                properties: {
                  kind: { type: "string", enum: [...PRINCIPAL_KINDS] },
                  id: { type: "string", description: "mc-token, an akc_ credential id, an OAuth client id, or operator." },
                },
              },
            },
            queue: {
              oneOf: [
                {
                  type: "object",
                  additionalProperties: false,
                  required: ["type", "platform"],
                  properties: { type: { const: "tasks" }, platform: { type: "string" }, machine: { type: ["string", "null"] } },
                  description: "Queued tasks for this platform or any, unpinned or pinned to machine: what claimNextTask would hand out.",
                },
                {
                  type: "object",
                  additionalProperties: false,
                  required: ["type", "queue"],
                  properties: { type: { const: "collector" }, queue: { type: "string" } },
                  description: "A sweep.queue queue id. Unknown unless the newest observation is complete and fresh.",
                },
              ],
            },
            scheduler: {
              type: ["object", "null"],
              additionalProperties: false,
              required: ["source", "job_id"],
              properties: { source: { type: "string" }, job_id: { type: "string" } },
              description: "A held pause of this job suppresses consumer-silent. It does not change the brief's coordinator verdict.",
            },
            enabled: { type: "boolean", default: true },
            max_silence_hours: { type: "number", exclusiveMinimum: 0, maximum: 168, default: DEFAULT_SILENCE_HOURS },
          },
        },
        SweepCheck: {
          type: "object",
          required: ["check", "state", "evaluated_at", "complete", "unvisited", "counts", "emitted", "entities", "entities_truncated", "error"],
          properties: {
            check: { type: "string", enum: [...SWEEP_CONDITIONS] },
            state: { type: "string", enum: ["firing", "clear", "held", "unknown", "not_configured"] },
            evaluated_at: { type: ["string", "null"], format: "date-time", description: "Database instant read after the check's lock." },
            complete: { type: "boolean", description: "False when entities were left unvisited. Unvisited entities are not clear." },
            unvisited: { type: "integer" },
            counts: { type: "object", properties: { firing: { type: "integer" }, clear: { type: "integer" }, held: { type: "integer" }, unknown: { type: "integer" } } },
            emitted: { type: "array", items: { type: "string" }, description: "gh_events delivery ids written by this run (sweep: namespace)." },
            entities: { type: "array", maxItems: 100, items: { type: "object", additionalProperties: true } },
            entities_truncated: { type: "boolean" },
            error: { type: ["string", "null"], description: "Why the check is unknown. Never the exception text." },
            note: { type: "string" },
          },
        },
        SweepRun: {
          type: "object",
          required: ["ok", "checks", "retention"],
          properties: {
            ok: { type: "boolean", const: true },
            checks: { type: "array", items: ref("SweepCheck") },
            retention: {
              type: "object",
              required: ["state", "deleted", "batches", "complete", "horizon_days", "error"],
              properties: {
                state: { type: "string", enum: ["ok", "unknown"] },
                evaluated_at: { type: ["string", "null"], format: "date-time" },
                deleted: { type: "integer" },
                batches: { type: "integer" },
                complete: { type: "boolean", description: "False when the batch cap stopped before every expired row was deleted." },
                horizon_days: { type: "integer", const: RETENTION_DAYS },
                error: { type: ["string", "null"] },
              },
            },
          },
        },
        PausedSection: {
          type: "object",
          required: ["measured", "error", "jobs_total", "jobs", "truncated", "counts"],
          description: "measured false, or jobs_total 0, is DATA INCOMPLETE in the brief, never none.",
          properties: {
            measured: { type: "boolean" },
            error: { type: ["string", "null"] },
            generated_at: { type: ["string", "null"], format: "date-time" },
            jobs_total: { type: ["integer", "null"] },
            truncated: { type: "boolean" },
            counts: { type: "object", properties: { held: { type: "integer" }, unexplained: { type: "integer" }, expired: { type: "integer" }, unknown: { type: "integer" } } },
            jobs: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  source: { type: "string" },
                  job_id: { type: "string" },
                  classification: { type: "string", enum: ["held", "unexplained", "expired", "unknown"] },
                  state: { type: "string", enum: ["active", "paused"] },
                  age_hours: { type: ["number", "null"] },
                  report_age_hours: { type: ["number", "null"] },
                  paused_at: { type: ["string", "null"] },
                  reason: { type: ["string", "null"] },
                  until: { type: ["string", "null"] },
                  decision: { type: ["string", "null"] },
                },
              },
            },
          },
        },
        RepoInput: {
          type: "object",
          required: ["repo", "label", "short", "color", "blockedLabel"],
          properties: {
            repo: { type: "string", maxLength: 100, description: "owner/name" },
            label: { type: "string", minLength: 1, maxLength: 40 },
            short: { type: "string" },
            color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$" },
            blockedLabel: { type: ["string", "null"] },
            pinned: { type: "boolean", description: "Always show on the brief, including after the activity window. Hide wins over pin." },
            hidden: { type: "boolean", description: "Collected, but omitted from the brief and the board. Hide wins over pin." },
            origin: { type: "string", enum: ["manual", "auto"], description: "manual is hand-added. auto is discovered and is kept when a save omits it." },
          },
        },
        WatchedOwnerInput: {
          type: "object",
          required: ["owner"],
          properties: {
            owner: { type: "string", maxLength: 39, description: "GitHub user or organization login. Stored lowercase." },
            activity_days: { type: "integer", minimum: 1, maximum: 3650, description: "Repos with a push older than this drop off the brief. Default 30. The boundary day is still shown." },
            activityDays: { type: "integer", minimum: 1, maximum: 3650, description: "Same as activity_days. Sending both is 400." },
            include_forks: { type: "boolean", description: "Default false. Forks stay out of the brief unless this is true." },
            includeForks: { type: "boolean" },
            include_archived: { type: "boolean", description: "Default false." },
            includeArchived: { type: "boolean" },
          },
        },
        WatchedOwner: {
          type: "object",
          required: ["owner", "activity_days", "include_forks", "include_archived"],
          properties: {
            owner: { type: "string" },
            activity_days: { type: "integer" },
            include_forks: { type: "boolean" },
            include_archived: { type: "boolean" },
            last_error: { type: ["string", "null"], description: "Set when gh repo list failed, was rate-limited, or returned no repos. The stored text is a fixed summary for that failure, not the collector diagnostic. A truncated list stores a warning here and still sets last_discovered_at." },
            last_error_at: { type: ["string", "null"], format: "date-time" },
            last_discovered_at: { type: ["string", "null"], format: "date-time" },
            actor_type: { type: ["string", "null"], enum: ["human", "agent", null] },
            actor_id: { type: ["string", "null"] },
          },
        },
        WatchedOwners: {
          type: "object",
          required: ["writable", "max", "version", "owners"],
          properties: {
            writable: { type: "boolean" },
            max: { type: "integer", const: MAX_OWNERS },
            version: { type: "string" },
            owners: { type: "array", items: ref("WatchedOwner") },
          },
        },
        OwnerList: {
          type: "object",
          required: ["owners"],
          properties: {
            version: { type: "string", description: "Version from the last GET. A mismatch is 409 stale and writes nothing." },
            dry_run: dryRunFlag,
            owners: { type: "array", maxItems: MAX_OWNERS, items: ref("WatchedOwnerInput") },
          },
        },
        OwnerDiscoveryOk: {
          type: "object",
          required: ["owner", "ok", "swept_at", "repos"],
          properties: {
            owner: { type: "string" },
            ok: { const: true },
            error: { type: ["string", "null"] },
            truncated: { type: "boolean" },
            swept_at: { type: "string", format: "date-time" },
            repos: { type: "array", items: discoveryListedRepo },
          },
        },
        OwnerDiscoveryFailed: {
          type: "object",
          required: ["owner", "ok", "swept_at"],
          properties: {
            owner: { type: "string" },
            ok: { const: false },
            error: { type: ["string", "null"] },
            swept_at: { type: "string", format: "date-time" },
          },
        },
        OwnerDiscovery: {
          type: "object",
          required: ["results"],
          properties: {
            results: {
              type: "array",
              items: {
                type: "object",
                required: ["owner", "ok", "swept_at"],
                discriminator: {
                  propertyName: "ok",
                  mapping: {
                    true: "#/components/schemas/OwnerDiscoveryOk",
                    false: "#/components/schemas/OwnerDiscoveryFailed",
                  },
                },
                oneOf: [ref("OwnerDiscoveryOk"), ref("OwnerDiscoveryFailed")],
                properties: {
                  owner: { type: "string" },
                  ok: { type: "boolean" },
                  error: { type: ["string", "null"] },
                  truncated: { type: "boolean", description: "True when gh repo list hit the 1000-repo cap. Seen repos are updated. Others are not marked gone." },
                  swept_at: { type: "string", format: "date-time", description: "Required RFC 3339 collector time just before gh repo list. More than 5 minutes in the future is 400. A sweep that is not newer than last_discovered_at is skipped." },
                  repos: {
                    type: "array",
                    description: "Required when ok is true.",
                    items: discoveryListedRepo,
                  },
                },
              },
            },
          },
        },
        RepoOverride: {
          type: "object",
          required: ["repo"],
          anyOf: [
            { required: ["pinned"] },
            { required: ["hidden"] },
          ],
          properties: {
            repo: { type: "string", description: "owner/name" },
            pinned: { type: "boolean" },
            hidden: { type: "boolean", description: "Hide wins over pin. The repo stays collected and drops off the brief." },
            dry_run: dryRunFlag,
          },
        },
        RepoList: {
          type: "object",
          required: ["repos"],
          properties: {
            version: { type: "string", description: "Version from the last GET. A mismatch is 409 stale and writes nothing." },
            dry_run: dryRunFlag,
            repos: {
              type: "array",
              minItems: 1,
              maxItems: MAX_REPOS,
              items: ref("RepoInput"),
            },
          },
        },
        WatchedRepo: {
          type: "object",
          required: ["repo", "label", "short", "color", "blockedLabel"],
          properties: {
            repo: { type: "string", description: "owner/name" },
            label: { type: "string" },
            short: { type: "string" },
            color: { type: "string" },
            blockedLabel: { type: ["string", "null"] },
            origin: { type: "string", enum: ["manual", "auto"] },
            pinned: { type: "boolean", description: "Always show on the brief, including after the activity window. Hide wins over pin." },
            hidden: { type: "boolean", description: "Collected, but omitted from the brief and the board. Hide wins over pin." },
            gone: { type: "boolean", description: "True when the repo left the last successful non-truncated gh repo list. The row is kept. A gone repo is not shown, including when it is pinned." },
            shown: { type: "boolean", description: "False drops the repo off the brief and the board. Omitted means show." },
            isFork: { type: "boolean", description: "True when the repo is a fork." },
            isArchived: { type: "boolean", description: "True when the repo is archived." },
            lastActivityAt: { type: ["string", "null"], format: "date-time", description: "Last push time from gh. The activity window uses this." },
            fieldsOverridden: {
              type: ["boolean", "null"],
              description: "True after a hand-added save overrode label, short, color, or blocked label on an auto row. False after a later save cleared that override. Null means discovery owns those fields. Omitting the field is the same as null.",
            },
          },
        },
        WatchedRepos: {
          type: "object",
          required: ["source", "writable", "max", "version", "repos"],
          properties: {
            source: { type: "string", enum: ["database", "file"] },
            writable: { type: "boolean" },
            max: { type: "integer", const: MAX_REPOS },
            version: { type: "string" },
            repos: { type: "array", items: ref("WatchedRepo") },
          },
        },
        UsageFact: {
          type: "object",
          required: ["source", "account_id", "model", "last_seen_at"],
          properties: {
            source: { type: "string", enum: [...USAGE_SOURCES] },
            account_id: { type: "string" },
            profile: { type: ["string", "null"] },
            session_id: { type: ["string", "null"] },
            model: { type: "string" },
            billing_provider: { type: ["string", "null"] },
            billing_mode: { type: ["string", "null"] },
            cron_job_id: { type: ["string", "null"] },
            cron_job_name: { type: ["string", "null"] },
            task: { type: ["string", "null"] },
            api_call_count: { type: "number" },
            input_tokens: { type: "number" },
            output_tokens: { type: "number" },
            cache_read_tokens: { type: "number" },
            cache_write_tokens: { type: "number" },
            reasoning_tokens: { type: "number" },
            paid_cost_usd: { type: "number" },
            shadow_cost_usd: { type: "number" },
            price_version: { type: ["string", "null"] },
            cost_status: { type: ["string", "null"] },
            first_seen_at: { type: ["string", "null"] },
            last_seen_at: { type: "string", format: "date-time" },
            detail: { type: ["object", "null"], additionalProperties: true },
          },
        },
        UsageIngest: {
          type: "object",
          required: ["facts"],
          properties: {
            collected_at: { type: "string", format: "date-time" },
            kind: { type: "string" },
            facts: { type: "array", items: ref("UsageFact") },
            snapshot: {
              type: "object",
              required: ["account_id"],
              properties: {
                account_id: { type: "string" },
                collected_at: { type: "string", format: "date-time" },
                balance_usd: { type: ["number", "null"] },
                credits_remaining: { type: ["number", "null"] },
                quota_detail: {},
                detail: {},
              },
            },
          },
        },
        ProgressIngest: {
          type: "object",
          required: ["repos"],
          properties: {
            collected_at: { type: "string", format: "date-time" },
            kind: { type: "string", enum: [...PROGRESS_INGEST_KINDS] },
            repos: {
              type: "array",
              minItems: 1,
              items: ref("SnapshotInput"),
            },
          },
        },
        SnapshotInput: {
          type: "object",
          required: ["repo"],
          properties: {
            repo: { type: "string" },
            label: { type: "string" },
            open_issues: { type: "number" },
            open_prs: { type: "number" },
            blocked_issues: { type: "number" },
            merged_prs_24h: { type: "number" },
            issues_closed_24h: { type: "number" },
            issues_opened_24h: { type: "number" },
            total_issues_created: { type: "number" },
            total_issues_closed: { type: "number" },
            total_prs_merged: { type: "number" },
            review_rounds: { type: "number" },
            no_verdict_rate: { type: "number" },
            detail: { type: "object", additionalProperties: true },
          },
        },
        CreateTask: {
          type: "object",
          required: ["title"],
          properties: {
            title: { type: "string" },
            description: { type: "string" },
            project: { type: "string" },
            platform: { type: "string", enum: [...TASK_PLATFORMS] },
            machine: { type: "string" },
            priority: { type: "integer", minimum: 1, maximum: 3 },
            reviewer_platform: { type: "string", enum: [...REVIEWER_PLATFORMS] },
            created_by: {
              type: "string",
              description: "Free-text label stored on the task. It does not set actor_type or actor_id.",
            },
          },
        },
        ClaimTask: {
          type: "object",
          required: ["platform", "agent_id"],
          properties: {
            platform: { type: "string" },
            machine: { type: "string" },
            agent_id: { type: "string" },
            project: {
              type: "string",
              minLength: 1,
              maxLength: 100,
              description:
                "Optional exact case-sensitive task lane. Omit it to claim any project. Null, blank, a trailing newline, or any other non-lane is validation_failed and writes nothing.",
            },
            task_id: {
              type: "integer",
              minimum: 1,
              maximum: 9007199254740991,
              description:
                "Optional exact task id. Omit it to claim the next queued task. Null, a string, a fraction, zero, a negative, or an integer above 9007199254740991 is validation_failed and writes nothing. A present id claims that queued row only when it matches platform, machine, and project. A miss is task null and does not claim another row.",
            },
          },
        },
        PatchTask: {
          type: "object",
          properties: {
            status: { type: "string", enum: [...TASK_STATUSES] },
            result: { type: "string" },
            cost_usd: { type: "number" },
            session_id: { type: "string" },
            assigned_agent: { type: "string" },
            agent_id: { type: "string" },
            dry_run: dryRunFlag,
            expected_revision: expectedRevision,
          },
        },
        Task: {
          type: "object",
          required: [
            "id",
            "title",
            "description",
            "project",
            "platform",
            "machine",
            "priority",
            "status",
            "reviewer_platform",
            "assigned_agent",
            "session_id",
            "result",
            "cost_usd",
            "created_by",
            "actor_type",
            "actor_id",
            "created_at",
            "claimed_at",
            "updated_at",
            "completed_at",
          ],
          properties: {
            id: { type: "integer" },
            title: { type: "string" },
            description: { type: ["string", "null"] },
            project: { type: ["string", "null"] },
            platform: { type: "string", enum: [...TASK_PLATFORMS] },
            machine: { type: ["string", "null"] },
            priority: { type: "integer" },
            status: { type: "string", enum: [...TASK_STATUSES] },
            reviewer_platform: { type: ["string", "null"], enum: [...REVIEWER_PLATFORMS, null] },
            assigned_agent: { type: ["string", "null"] },
            session_id: { type: ["string", "null"] },
            result: { type: ["string", "null"] },
            cost_usd: { type: ["number", "null"] },
            created_by: { type: ["string", "null"] },
            actor_type: actorType,
            actor_id: actorId,
            created_at: { type: "string", format: "date-time" },
            claimed_at: { type: ["string", "null"], format: "date-time" },
            updated_at: { type: "string", format: "date-time" },
            completed_at: { type: ["string", "null"], format: "date-time" },
          },
        },
        Message: {
          type: "object",
          required: [
            "id",
            "agent_id",
            "body",
            "created_by",
            "actor_type",
            "actor_id",
            "created_at",
            "delivered_at",
            "acked_at",
            "direction",
            "in_reply_to",
            "thread_id",
            "read_by_dashboard_at",
          ],
          properties: {
            id: { type: "integer" },
            agent_id: { type: "string" },
            body: { type: "string" },
            created_by: {
              type: ["string", "null"],
              description: "Free-text label. It does not set actor_type or actor_id.",
            },
            actor_type: actorType,
            actor_id: actorId,
            created_at: { type: "string", format: "date-time" },
            delivered_at: { type: ["string", "null"], format: "date-time" },
            acked_at: { type: ["string", "null"], format: "date-time" },
            direction: { type: "string", enum: ["inbound", "outbound"] },
            in_reply_to: { type: ["integer", "null"] },
            thread_id: { type: ["string", "null"] },
            read_by_dashboard_at: { type: ["string", "null"], format: "date-time" },
          },
        },
        MemoryItem: {
          type: "object",
          required: ["id", "key", "content", "tags", "agent_id", "created_at", "updated_at"],
          properties: {
            id: { type: "integer" },
            key: { type: ["string", "null"] },
            content: { type: "string" },
            tags: { type: "array", items: { type: "string" } },
            agent_id: { type: ["string", "null"] },
            created_at: { type: "string", format: "date-time" },
            updated_at: { type: "string", format: "date-time" },
          },
        },
        RememberInput: {
          type: "object",
          required: ["content"],
          properties: {
            content: { type: "string" },
            key: {
              type: "string",
              minLength: 1,
              maxLength: 200,
              description: "1 to 200 characters and no control characters. Omit it to insert a note with no key. Null is treated as omitted.",
            },
            tags: { type: "array", items: { type: "string" } },
            agent_id: { type: ["string", "null"] },
            dry_run: dryRunFlag,
            expected_revision: expectedRevision,
          },
        },
        DryRunChange: {
          type: "object",
          required: ["op", "summary", "before", "after"],
          properties: {
            op: { type: "string", enum: ["add", "remove", "update", "reorder", "overwrite", "insert"] },
            summary: { type: "string" },
            before: { type: ["object", "null"], additionalProperties: true },
            after: { type: ["object", "null"], additionalProperties: true },
          },
        },
        DryRunResult: {
          type: "object",
          required: ["dry_run", "applied", "would_write", "action", "changes", "affected"],
          properties: {
            dry_run: { type: "boolean", const: true },
            applied: { type: "boolean", const: false },
            would_write: { type: "boolean" },
            action: {
              type: "string",
              enum: ["replace_repos", "replace_owners", "cancel_task", "update_task", "overwrite_memory", "insert_memory"],
            },
            changes: { type: "array", items: ref("DryRunChange") },
            affected: { type: "array", items: { type: "object", additionalProperties: true } },
            expected_revision: {
              type: "string",
              description:
                "Token to send back as expected_revision. The md5 of the row from the same read, or the literal absent when a memory key has no row.",
            },
            note: { type: "string" },
          },
        },
        // Only PUT /api/settings/repos adds source. The other dry-run routes return DryRunResult.
        RepoDryRunResult: {
          description: "PUT /api/settings/repos with dry_run true. DryRunResult plus where the watched list came from.",
          allOf: [
            ref("DryRunResult"),
            {
              type: "object",
              properties: {
                source: {
                  type: "string",
                  enum: ["database", "file"],
                  description:
                    "When a database is connected and source is file, that baseline is the empty stored list, not the file fallback.",
                },
              },
            },
          ],
        },
        Decision: {
          type: "object",
          required: [
            "id",
            "key",
            "source",
            "repo",
            "repo_short",
            "number",
            "url",
            "title",
            "why",
            "options",
            "recommended",
            "requested_by",
            "status",
            "decision",
            "decided_by",
            "decided_at",
            "defer_until",
            "kind",
            "labels",
            "opened_at",
            "github_present",
            "first_seen_at",
            "last_seen_at",
            "created_at",
            "updated_at",
            "revision",
            "age_days",
            "actor_type",
            "actor_id",
            "chosen_option",
            "writeback",
          ],
          properties: {
            id: { type: "integer" },
            key: { type: "string" },
            source: { type: "string" },
            repo: { type: ["string", "null"], description: "owner/name. The morning brief joins on this." },
            repo_short: { type: ["string", "null"], description: "Config short name. Display only." },
            number: { type: ["integer", "null"] },
            url: { type: ["string", "null"] },
            title: { type: "string" },
            why: { type: ["string", "null"] },
            options: { description: "JSON value stored with the row. Null when unset." },
            recommended: { type: ["string", "null"] },
            requested_by: { type: ["string", "null"] },
            status: { type: "string", enum: [...DECISION_STATUSES] },
            decision: { type: ["string", "null"] },
            decided_by: { type: ["string", "null"] },
            decided_at: { type: ["string", "null"], format: "date-time" },
            defer_until: { type: ["string", "null"], format: "date-time" },
            kind: { type: ["string", "null"], enum: ["issue", "pr", null] },
            labels: { type: ["array", "null"], items: { type: "string" }, description: "Null when the column was never written. An empty list is a real value." },
            opened_at: { type: ["string", "null"], format: "date-time" },
            github_present: { type: ["boolean", "null"] },
            first_seen_at: { type: "string", format: "date-time" },
            last_seen_at: { type: "string", format: "date-time" },
            created_at: { type: "string", format: "date-time" },
            updated_at: { type: "string", format: "date-time" },
            revision: {
              type: "integer",
              minimum: 0,
              description: "Optimistic concurrency token. Increments on every mutation. Not a timestamp.",
            },
            age_days: { type: "integer", description: "Whole days from opened_at, else first_seen_at, to now." },
            actor_type: { type: ["string", "null"], enum: ["human", "agent", null] },
            actor_id: { type: ["string", "null"] },
            chosen_option: { type: ["string", "null"] },
            writeback: {
              type: ["string", "null"],
              enum: ["written", "not_written", null],
              description: "Null when the row has no GitHub target, or before it is decided. not_written means the row is decided and the GitHub comment did not land.",
            },
          },
        },
        BriefDecision: {
          type: "object",
          required: ["repo", "repo_short", "number", "title", "url", "kind", "age_hours", "age_days", "labels"],
          properties: {
            repo: { type: "string", description: "owner/name." },
            repo_short: { type: "string", description: "Config short name. Display only." },
            number: { type: "integer" },
            title: { type: "string" },
            url: { type: "string" },
            kind: { type: "string", enum: ["issue", "pr"] },
            age_hours: { type: "number" },
            age_days: { type: "integer" },
            labels: { type: "array", items: { type: "string" } },
          },
        },
        DecisionUpsert: {
          type: "object",
          required: ["key", "source", "title"],
          description:
            "Upsert by key. A body field status does not decide the row. A new key is open. decided and deferred stay unless force is true. withdrawn returns to open without force. A github-label upsert that omits github_present stores true.",
          properties: {
            key: { type: "string", minLength: 1, maxLength: 300 },
            source: { type: "string", description: "Short lowercase slug." },
            repo: { type: ["string", "null"], description: "owner/name." },
            repo_short: { type: ["string", "null"], maxLength: 64 },
            number: { type: ["integer", "null"], minimum: 1 },
            url: { type: ["string", "null"] },
            title: { type: "string", minLength: 1, maxLength: 500 },
            why: { type: ["string", "null"] },
            options: { type: ["array", "null"], maxItems: 20 },
            recommended: { type: ["string", "null"] },
            requested_by: { type: ["string", "null"] },
            kind: { type: ["string", "null"], enum: ["issue", "pr", null] },
            labels: { type: ["array", "null"], maxItems: 30, items: { type: "string", minLength: 1, maxLength: 100 } },
            opened_at: { type: ["string", "null"], format: "date-time" },
            first_seen_at: { type: ["string", "null"], format: "date-time" },
            github_present: { type: ["boolean", "null"] },
            force: {
              type: "boolean",
              description: "When true, reopen a decided or deferred row to open and clear the answer. Omitted is false.",
            },
          },
        },
        DecisionReconcile: {
          type: "object",
          required: ["reconcile"],
          description: "Withdraw label-sourced rows for one repo that this sweep did not see. Mutually exclusive with a decision upsert.",
          properties: {
            reconcile: {
              type: "object",
              required: ["repo", "seen_keys"],
              properties: {
                repo: { type: "string", description: "owner/name." },
                source: { type: "string", default: "github-label", description: "Short lowercase slug. Default github-label." },
                seen_keys: {
                  type: "array",
                  maxItems: 5000,
                  items: { type: "string" },
                  description: "Keys still present. Each must start with github:<repo>#. Empty withdraws every row for that repo and source.",
                },
              },
            },
          },
        },
        PatchDecision: {
          type: "object",
          minProperties: 1,
          description:
            "At least one of status, decision, decided_by, or defer_until. status decided requires decision text or option_id and sets decided_at to now. status deferred requires defer_until in the future. A date-only defer_until is the end of that UTC day. A past or impossible date is 400 validation_failed. status open clears the answer. status withdrawn sets github_present false. decided_by in this body is ignored. The stored decided_by and actor fields come from the principal, and are null for dev-open. expected_revision must match the row or the response is 409 stale. expected_updated_at is accepted and is not compared. Deciding, deferring, or withdrawing a decided or withdrawn row is 409 conflict. Reopening while an unexpired write-back claim holds the row is 409 writeback_in_progress.",
          properties: {
            status: { type: "string", enum: [...DECISION_STATUSES] },
            decision: { type: ["string", "null"] },
            decided_by: { type: ["string", "null"], description: "Ignored. The stored actor comes from the principal." },
            defer_until: {
              description: "An ISO 8601 date-time, or a YYYY-MM-DD date. A date is the end of that UTC day. Null clears it when status is not deferred.",
              oneOf: [
                { type: "string", format: "date-time" },
                { type: "string", format: "date" },
                { type: "null" },
              ],
            },
            option_id: { type: "string" },
            expected_updated_at: { type: "string", format: "date-time", description: "Accepted for older clients. Not compared." },
            expected_revision: { type: "integer", minimum: 0, description: "revision from the row you loaded. A mismatch is 409 stale." },
          },
        },
        RetryDecisionWriteback: {
          type: "object",
          description: "Retry the GitHub comment for a decided row. Does not decide the row again. expected_revision is the concurrency token. expected_updated_at is accepted and is not compared.",
          properties: {
            expected_updated_at: { type: "string", format: "date-time" },
            expected_revision: { type: "integer", minimum: 0 },
          },
        },
        CreateCredential: {
          type: "object",
          required: ["label", "scopes"],
          properties: {
            label: { type: "string", minLength: 1, maxLength: LABEL_MAX },
            scopes: {
              type: "array",
              minItems: 1,
              maxItems: SCOPES.length,
              items: { type: "string", enum: [...SCOPES] },
            },
            expires_at: { type: ["string", "null"], format: "date-time" },
            rate_limit_per_minute: {
              type: ["integer", "null"],
              minimum: RATE_LIMIT_MIN,
              maximum: RATE_LIMIT_MAX,
              description: `Requests per clock minute. Omitted or null is ${DEFAULT_REQUESTS_PER_MINUTE}.`,
            },
            rate_limit_per_day: {
              type: ["integer", "null"],
              minimum: RATE_LIMIT_MIN,
              maximum: RATE_LIMIT_MAX,
              description: `Requests per UTC day, reset at 00:00 UTC. Omitted or null is ${DEFAULT_REQUESTS_PER_DAY}.`,
            },
          },
        },
        UpdateCredentialLimits: {
          type: "object",
          additionalProperties: false,
          required: ["id"],
          minProperties: 2,
          properties: {
            id: { type: "string" },
            rate_limit_per_minute: { type: "integer", minimum: RATE_LIMIT_MIN, maximum: RATE_LIMIT_MAX },
            rate_limit_per_day: { type: "integer", minimum: RATE_LIMIT_MIN, maximum: RATE_LIMIT_MAX },
          },
        },
        WatchBeatWrite: {
          type: "object",
          additionalProperties: false,
          required: ["source", "status", "detail", "beat_at"],
          properties: {
            source: { type: "string", enum: [...WATCH_SOURCES] },
            status: { type: "string", enum: [...WATCH_STATUSES] },
            detail: {
              type: "string",
              description: "At most 500 Unicode code points. Empty is allowed.",
            },
            beat_at: {
              type: "string",
              format: "date-time",
              description:
                "Finite RFC 3339 instant with an explicit Z or ±HH:MM offset. The sender clock does not decide freshness.",
            },
          },
        },
        WatchBeat: {
          type: "object",
          required: ["source", "status", "detail", "beat_at", "received_at", "age_s"],
          properties: {
            source: { type: "string", enum: [...WATCH_SOURCES] },
            status: { type: "string", enum: [...WATCH_STATUSES] },
            detail: { type: "string" },
            beat_at: { type: "string", format: "date-time" },
            received_at: { type: "string", format: "date-time" },
            age_s: {
              type: "integer",
              minimum: 0,
              description: "Whole seconds from the database clock to received_at, never below 0. Not derived from beat_at.",
            },
          },
        },
      },
    },
    paths: {
      "/api/openapi.json": {
        get: operation({
          operationId: "getOpenApi",
          tags: ["auth"],
          summary: "OpenAPI 3.1 document for these routes.",
          security: [],
          responses: {
            "200": jsonResponse("This document.", { type: "object" }),
          },
        }),
      },
      "/api/login": {
        post: operation({
          operationId: "login",
          tags: ["auth"],
          summary: "Exchange the dashboard password for an mc_auth cookie.",
          security: [],
          requestBody: body({
            type: "object",
            properties: { password: { type: "string" } },
          }),
          responses: {
            "200": jsonResponse("Password accepted. Sets the mc_auth cookie.", {
              type: "object",
              required: ["ok"],
              properties: { ok: { type: "boolean" } },
            }),
            "400": jsonResponse("The body is not JSON. error stays invalid request.", ref("Error")),
            "401": jsonResponse("Wrong password.", ref("Error")),
            "429": jsonResponse("More than 5 attempts in 10 minutes from one client IP.", ref("Error")),
          },
        }),
      },
      "/api/fleet": {
        get: operation({
          operationId: "getFleet",
          tags: ["fleet"],
          summary: "Everything the dashboard needs in one call.",
          security: cookieOrBearer,
          responses: {
            "200": jsonResponse("Fleet agents, sessions, and recent events.", { type: "object" }),
            ...flatErrors,
          },
        }),
      },
      "/api/ingest": {
        post: operation({
          operationId: "ingestStatus",
          tags: ["fleet"],
          summary: "Record liveness from a hook, watcher, or daemon, or a trusted sweeper observation.",
          description:
            "A ReportInput event stores the verified caller as principal_kind and principal_id (legacy, agent, oauth, or session). Fields of that name in the body are ignored, and a dev-open write stores null provenance. A SweepIngest body (kind sweep.scheduler_job, sweep.queue, or sweep.pr_snapshot) needs the legacy MC_TOKEN: an agent credential with status:write, an OAuth token, or a dev-open caller is 403 trusted_writer_required and nothing is written. Any other kind that starts with sweep. or names a synthetic sweeper event is reserved: 403 for those callers, 400 for MC_TOKEN. An observation is validated before any write; an invalid one is 400 validation_failed with fields. A valid one writes its audit row and its projection in one transaction and answers outcome applied, refreshed, older, or replay. A scheduler observation that changes state without a higher transition is 409 conflict. A kind of run_complete whose detail is not a completed run is 400 validation_failed with error, code, cause, fix, and retryable. The message stays invalid completed-run metadata. Nothing is stored and no SQL runs.",
          security: bearerOnly,
          requestBody: body({ oneOf: [ref("ReportInput"), ref("SweepIngest")] }),
          responses: {
            "200": jsonResponse("Stored, or dropped in demo mode. For an observation: what it did to the projection.", {
              type: "object",
              properties: {
                ok: { type: "boolean" },
                kind: { type: "string" },
                outcome: { type: "string", enum: ["applied", "refreshed", "older", "replay"] },
                observation_id: { type: "string" },
                received_at: { type: "string", format: "date-time", description: "Database receipt instant." },
              },
            }),
            ...flatErrors,
            "403": jsonResponse("An agent credential lacks status:write, or a non-MC_TOKEN caller sent a reserved sweeper kind (trusted_writer_required).", ref("Error")),
            "409": jsonResponse("A scheduler observation changed state without a higher transition. Nothing was written.", ref("Error")),
            "503": jsonResponse("The database clock could not be read. Nothing was written. Retry.", ref("Error")),
          },
        }),
      },
      "/api/memory": {
        get: operation({
          operationId: "listMemory",
          tags: ["memory"],
          summary: "Memory browser feed.",
          security: cookieOrBearer,
          parameters: [
            query("query", { type: "string" }, "Free-text search."),
            query("tag", { type: "string" }, "One tag."),
            listLimitParam(50),
            listCursor,
            listFields,
          ],
          responses: {
            "200": jsonResponse("Matching notes, newest update first. next_cursor is absent unless limit or cursor was passed.", {
              type: "object",
              properties: {
                demo: { type: "boolean" },
                items: { type: "array", items: ref("MemoryItem") },
                next_cursor: nextCursor,
              },
            }),
            ...flatErrors,
          },
        }),
        post: operation({
          operationId: "remember",
          tags: ["memory"],
          summary: "Store a note, or preview the write.",
          description:
            "The REST twin of MCP remember. An agent credential needs memory:write. dry_run true returns the insert or the key overwrite and writes nothing. action is overwrite_memory when the key already exists, otherwise insert_memory. The preview includes expected_revision, the md5 of the row from that same read, or the literal absent when the key has no row. Sending that token makes the write conditional: a mismatch is 409 stale_write with current_revision and writes nothing. When expected_revision is present and the key is already gone, the route answers 404 not_found and writes nothing. Omitting expected_revision keeps the unconditional write. A non-boolean dry_run, or an expected_revision that is empty, non-string, or longer than 200 characters, is 400 and writes nothing. With no database, a dry run still describes the note and sets would_write to false. A confirm that omits expected_revision still answers the demo acknowledgement and does not store the note.",
          security: cookieOrBearer,
          requestBody: body(ref("RememberInput")),
          responses: {
            "200": jsonResponse("The stored note, or a preview that writes nothing.", {
              oneOf: [
                {
                  type: "object",
                  required: ["ok", "applied"],
                  properties: {
                    ok: { type: "boolean" },
                    applied: { type: "boolean" },
                    demo: { type: "boolean" },
                    note: { type: "string" },
                    item: ref("MemoryItem"),
                  },
                },
                ref("DryRunResult"),
              ],
            }),
            ...flatErrors,
            "404": jsonResponse(
              "No memory row has this key when expected_revision is present. code is not_found and error is not found. A missing key with no expected_revision still inserts.",
              ref("Error"),
            ),
            "409": staleWrite,
          },
        }),
      },
      "/api/messages": {
        get: operation({
          operationId: "listMessages",
          tags: ["messages"],
          summary: "Inbound inbox, or the full conversation.",
          security: cookieOrBearer,
          parameters: [
            query("agent_id", { type: "string" }, "Agent whose messages to read. Required.", { required: true }),
            query("ack", { type: "boolean" }, "When true, mark the returned inbound messages read."),
            query("conversation", { type: "boolean" }, "When true, return the full history."),
          ],
          responses: {
            "200": jsonResponse("Messages for the agent. Each message carries server-set actor_type and actor_id.", {
              type: "object",
              properties: {
                demo: { type: "boolean" },
                messages: { type: "array", items: ref("Message") },
              },
            }),
            ...flatErrors,
            "503": jsonResponse("The messages table is not set up.", ref("Error")),
          },
        }),
        post: operation({
          operationId: "enqueueMessage",
          tags: ["messages"],
          summary: "Operator enqueues an inbound message.",
          description:
            "The server sets actor_type and actor_id from the authenticated credential. created_by is a label and does not set those fields. When MC_DASHBOARD_PASSWORD is unset and the request presents no credential, both actor fields are null. body is at most 8000 characters. A longer body is 400 validation_failed and stores nothing. Optional header Idempotency-Key.",
          security: cookieOrBearer,
          parameters: [idempotencyHeader],
          requestBody: body({
            type: "object",
            required: ["agent_id", "body"],
            properties: {
              agent_id: { type: "string" },
              body: { type: "string", maxLength: 8000 },
              created_by: { type: "string" },
            },
          }),
          responses: {
            "200": jsonResponse("The message was stored. actor_type and actor_id are on message.", {
              type: "object",
              properties: {
                ok: { type: "boolean" },
                id: { type: "integer" },
                demo: { type: "boolean" },
                note: { type: "string" },
                message: ref("Message"),
              },
            }),
            ...flatErrors,
            "409": idempotencyConflict,
            "503": jsonResponse("The messages table is not set up.", ref("Error")),
          },
        }),
        patch: operation({
          operationId: "markMessagesRead",
          tags: ["messages"],
          summary: "Operator marks outbound replies read.",
          security: cookieOrBearer,
          requestBody: body({
            type: "object",
            required: ["agent_id"],
            properties: { agent_id: { type: "string" } },
          }),
          responses: {
            "200": jsonResponse("Replies marked read.", { type: "object" }),
            ...flatErrors,
            "503": jsonResponse("The messages table is not set up.", ref("Error")),
          },
        }),
      },
      "/api/messages/reply": {
        post: operation({
          operationId: "replyToOperator",
          tags: ["messages"],
          summary: "A non-MCP agent posts a reply.",
          description:
            "actor_type and actor_id are taken from the bearer, not from created_by. A dashboard session is human / operator. MC_TOKEN is agent / mc-token. Optional header Idempotency-Key.",
          security: bearerOnly,
          parameters: [idempotencyHeader],
          requestBody: body({
            type: "object",
            required: ["agent_id", "body"],
            properties: {
              agent_id: { type: "string" },
              body: { type: "string" },
              in_reply_to: { type: "integer" },
              created_by: { type: "string" },
            },
          }),
          responses: {
            "200": jsonResponse("The reply was stored. actor_type and actor_id are on message.", {
              type: "object",
              properties: {
                ok: { type: "boolean" },
                id: { type: "integer" },
                demo: { type: "boolean" },
                note: { type: "string" },
                message: ref("Message"),
              },
            }),
            ...flatErrors,
            "404": jsonResponse("in_reply_to does not exist.", ref("Error")),
            "409": idempotencyConflict,
            "503": jsonResponse("The messages table is not set up.", ref("Error")),
          },
        }),
      },
      "/api/tasks": {
        get: operation({
          operationId: "listTasks",
          tags: ["tasks"],
          summary: "List tasks.",
          security: cookieOrBearer,
          parameters: [
            query(
              "status",
              { type: "string", enum: ["open", "all", ...TASK_STATUSES] },
              "open, all, or one status. Default all on this route.",
            ),
            listLimitParam(100),
            listCursor,
            listFields,
          ],
          responses: {
            "200": jsonResponse("Tasks. actor_type and actor_id are server-set. next_cursor is absent unless limit or cursor was passed.", {
              type: "object",
              properties: {
                demo: { type: "boolean" },
                tasks: { type: "array", items: ref("Task") },
                next_cursor: nextCursor,
              },
            }),
            ...flatErrors,
          },
        }),
        post: operation({
          operationId: "createTask",
          tags: ["tasks"],
          summary: "Create a task.",
          description:
            "actor_type and actor_id on the returned task come from the authenticated credential. The body cannot set them. created_by is only a label. Optional header Idempotency-Key. The key is not a body field.",
          security: cookieOrBearer,
          parameters: [idempotencyHeader],
          requestBody: body(ref("CreateTask")),
          responses: {
            "200": jsonResponse("The task was queued, replayed for this Idempotency-Key, or dropped in demo mode.", {
              type: "object",
              properties: {
                ok: { type: "boolean" },
                demo: { type: "boolean" },
                note: { type: "string" },
                task: ref("Task"),
              },
            }),
            ...flatErrors,
            "409": idempotencyConflict,
          },
        }),
      },
      "/api/tasks/claim": {
        post: operation({
          operationId: "claimTask",
          tags: ["tasks"],
          summary: "Atomically claim one queued task for a platform.",
          description:
            "Omit task_id to claim the next queued task for the platform, in the existing priority order. Send task_id to claim that exact queued row only when it also matches platform, machine, and project. A miss returns task null and does not claim a different row or write a receipt. Null, a string, a fraction, zero, a negative, or an integer above 9007199254740991 is validation_failed and writes nothing. The rejected value is not echoed. With no database, an otherwise eligible body is still task null and demo true.",
          security: cookieOrBearer,
          requestBody: body(ref("ClaimTask")),
          responses: {
            "200": jsonResponse("The claimed task, or task null when none is queued or the exact task_id is not an eligible queued row.", {
              type: "object",
              properties: {
                task: { oneOf: [ref("Task"), { type: "null" }] },
              },
            }),
            ...flatErrors,
          },
        }),
      },
      "/api/tasks/{id}": {
        patch: operation({
          operationId: "updateTask",
          tags: ["tasks"],
          summary: "Report progress, cancel a task, or preview that write.",
          description:
            "dry_run true returns the affected task and the field diff and writes nothing. action is cancel_task when status is cancelled, otherwise update_task. The preview includes expected_revision. Sending that token makes the update conditional: a mismatch is 409 stale_write with current_revision and writes nothing, including no activity event. Omitting expected_revision keeps the unconditional update. A missing id is still 404. A non-boolean dry_run, or an expected_revision that is empty, non-string, or longer than 200 characters, is 400 and writes nothing. With no database, a dry run returns would_write false. A confirm that omits expected_revision still answers the demo acknowledgement and does not update a task.",
          security: cookieOrBearer,
          parameters: [pathParam("id", "Task id.", { type: "integer" })],
          requestBody: body(ref("PatchTask")),
          responses: {
            "200": jsonResponse("The updated task, a demo acknowledgement, or a preview that writes nothing.", {
              oneOf: [
                {
                  type: "object",
                  required: ["ok"],
                  properties: {
                    ok: { type: "boolean" },
                    demo: { type: "boolean" },
                    task: ref("Task"),
                  },
                },
                ref("DryRunResult"),
              ],
            }),
            ...flatErrors,
            "404": jsonResponse("No task has this id when a database is connected. Also when expected_revision is present and the id is already gone.", ref("Error")),
            "409": staleWrite,
          },
        }),
      },
      "/api/decisions": {
        get: operation({
          operationId: "listDecisions",
          tags: ["decisions"],
          summary: "Decision queue, oldest first.",
          description:
            "Dashboard session, MC_TOKEN, or an agent credential with decisions:read. An agent credential without decisions:read, including one that holds only decisions:write, is 403 insufficient_scope. status defaults to open and also returns deferred rows whose defer_until has passed. shape defaults to row. shape=brief ignores status and source: decisions is the morning-brief list from complete github-label rows, and incomplete_repos names owner/name repos whose brief-eligible rows are missing kind, labels, opened_at, or repo_short. A rejected status, shape, repo, source, or limit is 400 validation_failed.",
          security: cookieOrBearer,
          parameters: [
            query(
              "status",
              { type: "string", enum: [...LIST_STATUSES], default: "open" },
              "open, decided, deferred, withdrawn, or all. Default open. Ignored when shape is brief.",
            ),
            query(
              "shape",
              { type: "string", enum: [...LIST_SHAPES], default: "row" },
              "row is the queue. brief is the morning-brief decisions list plus incomplete_repos. Default row.",
            ),
            query("repo", { type: "string" }, "owner/name. Applies to row and brief."),
            query("source", { type: "string" }, "Source slug. Ignored when shape is brief."),
            query(
              "limit",
              { type: "integer", minimum: 1, maximum: 1000, default: 500 },
              "Maximum rows. Default 500. Maximum 1000.",
            ),
            query(
              "writeback",
              { type: "string", enum: ["written", "not_written"] },
              "written keeps only written rows. not_written keeps rows stamped not_written and a decided row whose writeback is still null, whose write-back claim is absent or older than the 180 second write-back lease, and whose writeback_lock_at, else decided_at, else updated_at, is older than that lease. Ignored when shape is brief.",
            ),
          ],
          responses: {
            "200": jsonResponse("Queue rows, the morning-brief list, or an empty demo list.", {
              oneOf: [
                {
                  type: "object",
                  required: ["demo", "decisions"],
                  description: "No database. shape is ignored.",
                  properties: {
                    demo: { type: "boolean", const: true },
                    decisions: { type: "array", maxItems: 0, items: ref("Decision") },
                  },
                },
                {
                  type: "object",
                  required: ["demo", "decisions"],
                  description: "shape=row.",
                  properties: {
                    demo: { type: "boolean", const: false },
                    decisions: { type: "array", items: ref("Decision") },
                  },
                },
                {
                  type: "object",
                  required: ["demo", "decisions", "incomplete_repos"],
                  description: "shape=brief.",
                  properties: {
                    demo: { type: "boolean", const: false },
                    decisions: { type: "array", items: ref("BriefDecision") },
                    incomplete_repos: { type: "array", items: { type: "string" } },
                  },
                },
              ],
            }),
            ...flatErrors,
          },
        }),
        post: operation({
          operationId: "upsertDecision",
          tags: ["decisions"],
          summary: "Upsert one decision, or reconcile a collector sweep.",
          description:
            "Dashboard session or MC_TOKEN. An agent credential is denied, including one that holds decisions:read or decisions:write, with 403 and code insufficient_scope. Send either a decision (key, source, title) or { reconcile }, not both. A non-JSON body is 400 invalid_json. A missing key, source, or title is 400 missing_field. Any other rejected field is 400 validation_failed. force true while an unexpired write-back claim holds a decided or deferred row is 409 writeback_in_progress and does not change the row. With no database the response is ok, demo, and note, and the row is dropped.",
          security: cookieOrBearer,
          requestBody: body({ oneOf: [ref("DecisionUpsert"), ref("DecisionReconcile")] }),
          responses: {
            "200": jsonResponse("The stored row, the reconcile counts, or a demo acknowledgement.", {
              oneOf: [
                {
                  type: "object",
                  required: ["ok", "demo", "note"],
                  properties: {
                    ok: { type: "boolean", const: true },
                    demo: { type: "boolean", const: true },
                    note: { type: "string" },
                  },
                },
                {
                  type: "object",
                  required: ["ok", "decision", "status_held"],
                  properties: {
                    ok: { type: "boolean", const: true },
                    decision: ref("Decision"),
                    status_held: {
                      type: "boolean",
                      description: "True when a decided or deferred row kept its status because force was not set.",
                    },
                  },
                },
                {
                  type: "object",
                  required: ["ok", "reconciled", "withdrawn"],
                  properties: {
                    ok: { type: "boolean", const: true },
                    reconciled: { type: "integer" },
                    withdrawn: { type: "integer" },
                  },
                },
              ],
            }),
            ...flatErrors,
          },
        }),
      },
      "/api/decisions/{id}": {
        patch: operation({
          operationId: "patchDecision",
          tags: ["decisions"],
          summary: "Record a decision, a deferral, or a withdrawal.",
          description:
            "Dashboard session, MC_TOKEN, or an agent credential with decisions:write. An agent credential without that scope is 403 insufficient_scope. decided_by in the body is ignored. The stored actor is the principal, or null for dev-open. status decided records the row and then comments on the GitHub issue named by the row key and removes the decision labels. A failed write-back still decides the row and sets writeback to not_written. A past or invalid defer_until is 400 validation_failed. expected_revision that does not match is 409 stale. expected_updated_at is accepted and is not compared. A decided or withdrawn row is 409 conflict, including a body that omits status. status open is the reopen, except while an unexpired write-back claim holds the row, which is 409 writeback_in_progress. A non-integer id is 400 validation_failed. A non-JSON body is 400 invalid_json. A body with none of status, decision, decided_by, or defer_until is 400 missing_field. An unknown id, when a database is connected, is 404 not_found and error stays Decision not found. Demo mode does not look the id up.",
          security: cookieOrBearer,
          parameters: [pathParam("id", "Decision id.", { type: "integer", minimum: 1 })],
          requestBody: body(ref("PatchDecision")),
          responses: {
            "200": jsonResponse("The updated row, or a demo acknowledgement.", {
              oneOf: [
                {
                  type: "object",
                  required: ["ok", "demo"],
                  properties: {
                    ok: { type: "boolean", const: true },
                    demo: { type: "boolean", const: true },
                  },
                },
                {
                  type: "object",
                  required: ["ok", "decision"],
                  properties: {
                    ok: { type: "boolean", const: true },
                    decision: ref("Decision"),
                  },
                },
              ],
            }),
            ...flatErrors,
            "404": jsonResponse(
              "No decision has this id when a database is connected. code is not_found and error is Decision not found.",
              ref("Error"),
            ),
            "409": jsonResponse(
              "code stale when expected_revision does not match. code conflict when the row is already decided or withdrawn. code writeback_in_progress when an unexpired write-back claim holds the row.",
              ref("Error"),
            ),
          },
        }),
      },
      "/api/decisions/{id}/writeback": {
        post: operation({
          operationId: "retryDecisionWriteback",
          tags: ["decisions"],
          summary: "Retry the GitHub comment for a decided row.",
          description:
            "Dashboard session, MC_TOKEN, or an agent credential with decisions:write. An agent credential without that scope is 403 insufficient_scope. Posts the decision comment unless an existing comment contains the full canonical text for this row, then removes decision labels. A marker alone does not count. Concurrent retries share a per-row lock. The issue is the one named by the row key. Does not decide the row again. A row that is not decided is 409 conflict. expected_revision that does not match is 409 stale. expected_updated_at is accepted and is not compared. No token, a GitHub 403 or 404, a network error, or a closed issue leaves writeback not_written. Demo mode does not look the id up.",
          security: cookieOrBearer,
          parameters: [pathParam("id", "Decision id.", { type: "integer", minimum: 1 })],
          requestBody: body(ref("RetryDecisionWriteback")),
          responses: {
            "200": jsonResponse("The row after the retry, or a demo acknowledgement.", {
              oneOf: [
                {
                  type: "object",
                  required: ["ok", "demo"],
                  properties: {
                    ok: { type: "boolean", const: true },
                    demo: { type: "boolean", const: true },
                  },
                },
                {
                  type: "object",
                  required: ["ok", "decision"],
                  properties: {
                    ok: { type: "boolean", const: true },
                    decision: ref("Decision"),
                  },
                },
              ],
            }),
            ...flatErrors,
            "404": jsonResponse("No decision has this id when a database is connected.", ref("Error")),
            "409": jsonResponse("code stale or code conflict.", ref("Error")),
          },
        }),
      },
      "/api/velocity": {
        get: operation({
          operationId: "getVelocityBenchmarks", tags: ["progress"], summary: "Private development-velocity captures, baseline and compatible trends.",
          description: "Operator session or existing MC_TOKEN only; agents, OAuth and dev-open are denied. Returns up to 50 compatible series and 120 latest periods. Each interval selects the latest server-recorded revision. The first server-recorded capture stays the baseline even when older periods are imported later. Only the latest capture includes repository rows; history carries derived summaries. Responses are private, no-store. No database or missing approved history table returns 503, never synthetic data.",
          security: operatorSessionOrMcToken,
          parameters: [query("series", { type: "string", pattern: "^[0-9a-f]{64}$" }, "Compatible-series key from a previous response. Defaults to the newest period.")],
          responses: { "200": jsonResponse("Series, latest snapshot, immutable baseline and bounded history.", { type: "object", required: ["series", "selectedKey", "latest", "baseline", "history", "historyLimited"] }), ...flatErrors, "503": jsonResponse("History storage unavailable.", ref("Error")) },
        }),
      },
      "/api/velocity/ingest": {
        post: operation({
          operationId: "recordVelocityBenchmark", tags: ["progress"], summary: "Append an immutable, validated development-velocity capture.",
          description: "Operator session with exact same-origin Origin, or existing MC_TOKEN collector bearer. Agents, OAuth and dev-open are denied. UTF-8 JSON body is limited to 2 MB and 1000 repositories. Contract is src/lib/velocity.ts; scripts/convert-velocity.py converts the versioned evidence artifact. A local no-credential preview that does not call this endpoint is `pnpm exec tsx scripts/preview-velocity.ts CAPTURE.json`: stdout is the normalized snapshot (`preview`) and shared summary (`summary`). Validates complete calendar days, cohort/sample/count identities, unique repository scope and finite nonnegative values. Canonical payload SHA-256 is the primary key. Exact repeat imports return the original receipt with duplicate=true; changed evidence appends a row. No update/delete path. Server actor and record time are authoritative. No schema is applied by this endpoint.",
          security: operatorSessionOrMcToken,
          requestBody: body({ type: "object", required: ["schemaVersion", "metricVersion", "capturedAt", "captureKind", "window", "scope", "inventoryComplete", "source", "repositories"], properties: {
            schemaVersion: { type: "integer", const: 1 }, metricVersion: { type: "string", const: "observed-development-velocity-v1.0" }, capturedAt: { type: "string", format: "date-time" }, captureKind: { type: "string", enum: ["observed", "reconstructed"] },
            window: { type: "object", description: "start/end RFC3339 instants at local midnight, days 1–366, timezone IANA name; end is exclusive." }, scope: { type: "object", description: "owners (1–20), includeForks, includeArchived, cohort=pr-created-in-window." }, inventoryComplete: { type: "boolean" }, source: { type: "object", description: "artifactSha256, evidenceSha256, collectorVersion." }, repositories: { type: "array", maxItems: 1000, items: { type: "object" }, description: "Per-repository inventory, explicit PR/CI/CD coverage, additive counts, raw numeric samples and dense daily buckets. See the shared validator and converter." },
          }, additionalProperties: false }),
          responses: { "200": jsonResponse("Recorded receipt, including safe duplicate replay.", { type: "object", required: ["ok", "id", "scopeKey", "duplicate", "recordedAt"], properties: { ok: { const: true }, id: { type: "string" }, scopeKey: { type: "string" }, duplicate: { type: "boolean" }, recordedAt: { type: "string", format: "date-time" } } }), ...flatErrors, "413": jsonResponse("Payload too large.", ref("Error")), "415": jsonResponse("JSON content type required.", ref("Error")), "503": jsonResponse("Capture was not confirmed saved. Retry the identical capture after storage is available.", ref("Error")) },
        }),
      },
      "/api/progress": {
        get: operation({
          operationId: "getProgress",
          tags: ["progress"],
          summary: "Progress board data, read from Postgres.",
          security: cookieOrBearer,
          parameters: [
            query("window", { type: "string", enum: [...WINDOWS] }, "Time window. Default 24h."),
          ],
          responses: {
            "200": jsonResponse("Board payload.", { type: "object" }),
            ...flatErrors,
          },
        }),
      },
      "/api/progress/digest": {
        get: operation({
          operationId: "getProgressDigest",
          tags: ["progress"],
          summary: "The progress board as plain text.",
          security: cookieOrBearer,
          parameters: [
            query("window", { type: "string", enum: [...WINDOWS] }, "Time window. Default 24h."),
          ],
          responses: {
            "200": textResponse("Plain-text digest."),
            ...flatErrors,
          },
        }),
      },
      "/api/brief": {
        get: operation({
          operationId: "getMorningBrief",
          tags: ["progress"],
          summary: "Morning brief. Plain text by default; JSON when Accept asks for it.",
          description:
            "window is 24h (default) or 72h. Any other value, an empty value, a repeated window, or a key such as window[] is 400 validation_failed. The body is text/plain unless Accept lists application/json with a q strictly greater than the effective quality of text/plain (its own q, else text/*, else */*). Equal quality stays text. Accept */* alone stays text. A success response sends Vary: Accept. Errors are the JSON error body even when the client asked for text. Auth matches the other data routes: session cookie, MC_TOKEN, or an agent credential with progress:read. An akc_ token is checked even when MC_DASHBOARD_PASSWORD is unset. Counts, stuck PRs, and lead time come from repo_snapshots. A 72h median uses detail.merged timestamps and is not the stored 24h median. Decisions join on owner/name. A repo in the decisions incomplete_repos list has decisions null and is named on the brief's incomplete_repos. A missing decisions relation or a failed decisions query is decisions unavailable, not an empty list. The route does not call GitHub.",
          security: cookieOrBearer,
          parameters: [
            query("window", { type: "string", enum: ["24h", "72h"] }, "24h or 72h. Default 24h. Anything else is 400."),
          ],
          responses: {
            "200": {
              description: "The brief. text/plain is the default. application/json is the morning-brief object.",
              content: {
                "text/plain": { schema: { type: "string" } },
                "application/json": { schema: { type: "object", additionalProperties: true } },
              },
            },
            ...flatErrors,
          },
        }),
      },
      "/api/brief/alerts": {
        get: operation({
          operationId: "getBriefAlerts",
          tags: ["progress"],
          summary: "Threshold alert conditions. Does not send.",
          description:
            "Auth matches GET /api/brief: session cookie, MC_TOKEN, or an agent credential with progress:read. Returns the coordinator-silence, zero-merge, and decision-age conditions. condition is firing, clear, or unknown. unknown means that source could not be read or the merge history does not cover the window; it is not a clear. sent is true only when a brief_alerts latch exists and cleared_at is null, false when that table was read and the key is not latched, and null when the table could not be read. latches is unknown in that case. This route never inserts a message. With no database every condition is unknown.",
          security: cookieOrBearer,
          responses: {
            "200": jsonResponse("Current conditions and latch state.", ref("BriefAlerts")),
            ...flatErrors,
          },
        }),
      },
      "/api/brief/alerts/evaluate": {
        post: operation({
          operationId: "evaluateBriefAlerts",
          tags: ["progress"],
          summary: "Evaluate threshold alerts and send newly claimed ones.",
          description:
            "Auth matches POST /api/progress/ingest: Authorization Bearer MC_TOKEN. An agent credential is 403, including one with progress:read. The body is ignored. When brief.alerts.enabled is false the conditions are still computed, sent_count is 0, delivery is disabled, and no brief_alerts row is claimed or cleared. When enabled, one operator message is inserted per alert whose claim statement returns a row. The claim stores a claim_token and the evaluation's compute instant. Episode and repeat claims re-arm a cleared latch only when cleared_at is null or older than that instant. A clear writes cleared_at only when last_sent_at is older than the clear's instant. A decision claim inserts only while that decision is still open and still old enough. An event between compute and claim with no concurrent evaluation can still send once; the next evaluation clears it. A failed message insert restores the previous row only while that token still matches and cleared_at is still null. Coordinator silence re-claims after coordinatorRepeatHours. A zero-merge alert re-arms only after it clears. A decision alerts once per row. Unknown conditions are not claimed and do not clear an existing latch. failures names a latch read, claim, clear, message, or restore that threw.",
          security: bearerOnly,
          responses: {
            "200": jsonResponse("Conditions, plus sent_count for this call.", ref("BriefAlerts")),
            ...flatErrors,
          },
        }),
      },
      "/api/progress/ingest": {
        post: operation({
          operationId: "ingestProgress",
          tags: ["progress"],
          summary: "One collection tick from the progress collector.",
          security: bearerOnly,
          requestBody: body(ref("ProgressIngest")),
          responses: {
            "200": jsonResponse("Snapshots written, or dropped in demo mode.", { type: "object" }),
            ...flatErrors,
          },
        }),
      },
      "/api/settings/repos": {
        get: operation({
          operationId: "getWatchedRepos",
          tags: ["settings"],
          summary: "Repos the progress board watches.",
          security: cookieOrBearer,
          responses: {
            "200": jsonResponse("The current list and its version.", ref("WatchedRepos")),
            ...flatErrors,
          },
        }),
        put: operation({
          operationId: "putWatchedRepos",
          tags: ["settings"],
          summary: "Replace the watched-repo list, or preview that replace.",
          description:
            "dry_run true returns the diff against the stored rows the save would replace (adds, removes, updates, reorders) and writes nothing. The preview includes source. When a database is connected and source is file, that baseline is the empty stored list, not the file fallback. With no database, the diff stays against the file list. An omitted auto row is not a remove. When that row has fieldsOverridden true, the diff reports an update that resets label, short, color, and blocked label to the discovery defaults. A stale version is still 409. The version is checked again under the discovery write lock in the same transaction as the replace. A pin or hide that changed the list is 409 stale and is kept. With no database, a dry run returns that diff with would_write false instead of 409. A non-boolean dry_run is 400 and writes nothing.",
          security: cookieOrBearer,
          requestBody: body(ref("RepoList")),
          responses: {
            "200": jsonResponse("The stored list, or a preview that writes nothing.", {
              oneOf: [ref("WatchedRepos"), ref("RepoDryRunResult")],
            }),
            "400": jsonResponse("The list failed validation. errors is unchanged.", {
              allOf: [ref("Error"), { type: "object", properties: { errors: { type: "array" } } }],
            }),
            "401": flatErrors["401"],
            "403": flatErrors["403"],
            "409": jsonResponse("No database, or version does not match the stored list.", ref("Error")),
            "500": flatErrors["500"],
          },
        }),
        patch: operation({
          operationId: "patchWatchedRepo",
          tags: ["settings"],
          summary: "Pin or hide one watched repo.",
          description:
            "Sets pinned and hidden on one stored row. Takes the same advisory lock as discovery and repo replacement. Changing a flag changes the list version. Send at least one flag. Hide wins over pin: the repo stays collected and is left off the brief. A repo marked gone is not shown, including when it is pinned. Does not change origin. dry_run true returns before and after and writes nothing. With no database, the preview resolves the repo against the file fallback, returns before and after, and sets would_write false. An unknown repo is 404 in both modes.",
          security: cookieOrBearer,
          requestBody: body(ref("RepoOverride")),
          responses: {
            "200": jsonResponse("The stored list, or a preview that writes nothing.", {
              oneOf: [ref("WatchedRepos"), ref("DryRunResult")],
            }),
            "400": flatErrors["400"],
            "401": flatErrors["401"],
            "403": flatErrors["403"],
            "404": jsonResponse("That repo is not in the watched list.", ref("Error")),
            "409": jsonResponse("No database is connected.", ref("Error")),
            "500": flatErrors["500"],
          },
        }),
      },
      "/api/settings/owners": {
        get: operation({
          operationId: "getWatchedOwners",
          tags: ["settings"],
          summary: "GitHub owners whose repos are discovered.",
          description:
            "With no database, returns writable false and an empty owners list. A missing table is writable false and the same empty list, not a 500.",
          security: cookieOrBearer,
          responses: {
            "200": jsonResponse("The current owner list and its version.", ref("WatchedOwners")),
            ...flatErrors,
          },
        }),
        put: operation({
          operationId: "putWatchedOwners",
          tags: ["settings"],
          summary: "Replace the watched-owner list, or preview that replace.",
          description:
            "Auth matches PUT /api/settings/repos. An agent credential is 403 insufficient_scope. The actor is the principal, never a body field. dev-open stores null actor fields. Removing an owner does not delete repos already tracked. An empty owners list is allowed. dry_run true returns the diff and writes nothing. A stale version is 409. The version is checked again under a lock in the same transaction as the replace. With no database, or before the table exists, a dry run returns that diff with would_write false instead of 409, and a save is 409 conflict.",
          security: cookieOrBearer,
          requestBody: body(ref("OwnerList")),
          responses: {
            "200": jsonResponse("The stored list, or a preview that writes nothing.", {
              oneOf: [ref("WatchedOwners"), ref("DryRunResult")],
            }),
            "400": jsonResponse("The list failed validation.", {
              allOf: [ref("Error"), { type: "object", properties: { errors: { type: "array" } } }],
            }),
            "401": flatErrors["401"],
            "403": flatErrors["403"],
            "409": jsonResponse("No database, or version does not match the stored list.", ref("Error")),
            "500": flatErrors["500"],
          },
        }),
      },
      "/api/settings/owners/discover": {
        post: operation({
          operationId: "discoverWatchedOwners",
          tags: ["settings"],
          summary: "Apply one collector tick of gh repo list results.",
          description:
            "Auth matches PUT /api/settings/repos. A result with ok false, a rate-limit error, or zero repos records a fixed last_error summary for that failure, not the collector diagnostic, and does not change tracked repos. A truncated list updates the repos it saw, does not mark the others gone, and stores a warning on last_error while still setting last_discovered_at. An unknown owner is an error on that result and does not fail the batch. A duplicate owner in one request is 400 and writes nothing. A missing swept_at, a swept_at that is not RFC 3339, or a swept_at more than 5 minutes in the future is 400. pushedAt must be RFC 3339 or null; anything else is 400. Repo names that differ only by case in one result are 400. A repo name that is not safe to store fails that owner's sweep and writes no repo changes. New-repo activity uses swept_at, not the server clock. One owner's metadata update and repo changes commit together, under one global advisory lock shared by every owner, after reloading tracked repos. The lock is not held during gh repo list. swept_at orders overlapping ticks: a sweep that is not newer than last_discovered_at returns ok true with skipped stale and writes nothing. A short-name unique violation replans once and then is 409 with results plus added, updated, and marked_gone as empty arrays on the response and on each result. Discovery does not change pin, hide, label, short, color, origin, fieldsOverridden, or the actor who saved the owner. An existing repo is matched case-insensitively and keeps its stored casing. No database, or a missing watched_owners table, is 409 and includes results plus added, updated, and marked_gone as empty arrays on the response and on each result.",
          security: cookieOrBearer,
          requestBody: body(ref("OwnerDiscovery")),
          responses: {
            "200": jsonResponse("One outcome per owner.", {
              type: "object",
              required: ["results"],
              properties: {
                results: {
                  type: "array",
                  items: {
                    type: "object",
                    required: ["owner", "ok", "added", "updated", "marked_gone"],
                    properties: {
                      owner: { type: "string" },
                      ok: { type: "boolean" },
                      error: { type: ["string", "null"] },
                      skipped: { type: "string", enum: ["stale", "owner_removed", "rule_changed"], description: "stale is HTTP 200 with ok true and writes nothing. owner_removed and rule_changed stay ok false." },
                      added: { type: "integer" },
                      updated: { type: "integer" },
                      marked_gone: { type: "integer" },
                    },
                  },
                },
              },
            }),
            "400": flatErrors["400"],
            "401": flatErrors["401"],
            "403": flatErrors["403"],
            "409": jsonResponse("No database is connected, or watched_owners does not exist yet.", ref("Error")),
            "500": flatErrors["500"],
          },
        }),
      },
      "/api/settings/credentials": {
        get: operation({
          operationId: "listCredentials",
          tags: ["settings"],
          summary: "List agent credentials. No token and no hash.",
          description: "Dashboard session only. A request that sends Authorization is 401.",
          security: sessionOnly,
          responses: {
            "200": jsonResponse("Credentials without the secret.", { type: "object" }),
            "401": jsonResponse("No dashboard session, or an Authorization header was sent.", ref("ErrorMessage")),
            "500": jsonResponse("The store failed.", ref("ErrorMessage")),
          },
        }),
        post: operation({
          operationId: "createCredential",
          tags: ["settings"],
          summary: "Create an agent credential. The token is in this response only.",
          security: sessionOnly,
          requestBody: body(ref("CreateCredential")),
          responses: {
            "200": jsonResponse("The new credential, including token once.", { type: "object" }),
            "400": jsonResponse("The label, scopes, expiry, or a limit was rejected.", ref("ErrorMessage")),
            "401": jsonResponse("No dashboard session, or an Authorization header was sent.", ref("ErrorMessage")),
            "500": jsonResponse("The store failed.", ref("ErrorMessage")),
          },
        }),
        patch: operation({
          operationId: "updateCredentialLimits",
          tags: ["settings"],
          summary: "Change a credential's request limits. Counted requests are kept.",
          description:
            "Dashboard session only. A request that sends Authorization is 401. Send id and one or both limits. A limit left out keeps its value. Unknown fields, null, strings, fractions, zero, negatives, and values over 1000000 are 400. The requests already counted in the current minute and UTC day still count.",
          security: sessionOnly,
          requestBody: body(ref("UpdateCredentialLimits")),
          responses: {
            "200": jsonResponse("The credential with its new limits.", { type: "object" }),
            "400": jsonResponse("The body is not JSON, or a field was rejected.", ref("ErrorMessage")),
            "401": jsonResponse("No dashboard session, or an Authorization header was sent.", ref("ErrorMessage")),
            "404": jsonResponse("No credential has this id.", ref("ErrorMessage")),
            "500": jsonResponse("The store failed.", ref("ErrorMessage")),
          },
        }),
        delete: operation({
          operationId: "revokeCredential",
          tags: ["settings"],
          summary: "Revoke an agent credential by id.",
          security: sessionOnly,
          requestBody: body({
            type: "object",
            required: ["id"],
            properties: { id: { type: "string" } },
          }),
          responses: {
            "200": jsonResponse("The revoked row.", { type: "object" }),
            "400": jsonResponse("id is missing, or the body is not JSON.", ref("ErrorMessage")),
            "401": jsonResponse("No dashboard session, or an Authorization header was sent.", ref("ErrorMessage")),
            "404": jsonResponse("No credential has this id.", ref("ErrorMessage")),
            "500": jsonResponse("The store failed.", ref("ErrorMessage")),
          },
        }),
      },
      "/api/usage": {
        get: operation({
          operationId: "getUsage",
          tags: ["usage"],
          summary: "Usage ledger.",
          description:
            "Dashboard session, MC_TOKEN, or an agent credential with usage:read. An agent credential without usage:read is 403 insufficient_scope. window is 24h, 7d, or 30d. The default is a rolling 7 days.",
          security: cookieOrBearer,
          parameters: [
            query("window", { type: "string", enum: [...USAGE_WINDOWS] }, "Rolling window. Default 7d. Ignored when since and until are both set."),
            query("since", { type: "string", format: "date-time" }, "Range start. Used with until."),
            query("until", { type: "string", format: "date-time" }, "Range end. Used with since."),
          ],
          responses: {
            "200": jsonResponse("Usage summary. Stays 200 with setup_required when the table is missing.", { type: "object" }),
            ...flatErrors,
          },
        }),
      },
      "/api/usage/hidden-cards": {
        get: operation({
          operationId: "listHiddenUsageCards",
          tags: ["usage"],
          summary: "Usage cards hidden because they have no data source.",
          description: "Usage and Costs cards the operator hid because no tracking or feed is connected. Display only: no total reads this list. A stored key hides a card only while that card has no data; the page shows a card with data even when its key is stored. Keys are provider:<account_id>, grok:local, grok:openrouter, grok:shadow and claude:shadow. Dashboard session or MC_TOKEN. An agent credential is denied with 403. Without a database the list is kept in memory and demo is true.",
          security: operatorSessionOrMcToken,
          responses: {
            "200": jsonResponse("hidden (sorted card keys) and demo.", hiddenUsageCards),
            ...flatErrors,
          },
        }),
        put: operation({
          operationId: "setHiddenUsageCards",
          tags: ["usage"],
          summary: "Hide or show Usage cards that have no data source.",
          description: "Usage and Costs cards the operator hid because no tracking or feed is connected. Display only: no total reads this list. A stored key hides a card only while that card has no data; the page shows a card with data even when its key is stored. Keys are provider:<account_id>, grok:local, grok:openrouter, grok:shadow and claude:shadow. Dashboard session or MC_TOKEN. An agent credential is denied with 403. Without a database the list is kept in memory and demo is true. Body: cards (1 to 50 card keys) and hidden (true to hide, false to show). An unknown key or a non-boolean hidden is 400 validation_failed and writes nothing.",
          security: operatorSessionOrMcToken,
          requestBody: {
            required: true,
            content: { "application/json": { schema: {
              type: "object",
              required: ["cards", "hidden"],
              properties: {
                cards: { type: "array", minItems: 1, maxItems: 50, items: { type: "string" } },
                hidden: { type: "boolean" },
              },
            } } },
          },
          responses: {
            "200": jsonResponse("The hidden list after the write, and demo.", hiddenUsageCards),
            ...flatErrors,
          },
        }),
      },
      "/api/observability": {
        get: operation({
          operationId: "getObservability",
          tags: ["usage"],
          summary: "Run metrics for the Langfuse page.",
          description:
            "Dashboard session or MC_TOKEN. An agent credential is denied with 403 insufficient_scope. No agent scope grants this route. A store failure is 503 internal_error with error, code, cause, fix, and retryable. The body does not include the exception text.",
          security: operatorSessionOrMcToken,
          responses: {
            "200": jsonResponse("Run totals, recent runs, and per-model rollups. Carries demo: true without a database.", { type: "object" }),
            "401": jsonResponse("The credential is missing or not valid.", ref("Error")),
            "403": jsonResponse("An agent credential cannot call this route.", ref("Error")),
            "503": jsonResponse("Run metrics unavailable. Structured error; the exception text is not included.", ref("Error")),
          },
        }),
      },
      "/api/usage/ingest": {
        post: operation({
          operationId: "ingestUsage",
          tags: ["usage"],
          summary: "Ingest usage facts. Separate from liveness ingest.",
          description:
            "Bearer MC_TOKEN. An agent credential is denied with 403 insufficient_scope. The usage read scope does not grant this route.",
          security: bearerOnly,
          requestBody: body(ref("UsageIngest")),
          responses: {
            "200": jsonResponse("Facts written, or dropped in demo mode.", { type: "object" }),
            ...flatErrors,
            "503": jsonResponse("The usage tables are not set up.", ref("Error")),
          },
        }),
      },
      "/api/progress/collect": {
        get: operation({
          operationId: "collectProgress",
          tags: ["progress"],
          summary: "Run one hosted progress-collector tick.",
          description:
            "Operator route for a scheduler; vercel.json runs it every 5 minutes. Authenticate with Bearer CRON_SECRET (Vercel Cron), MC_TOKEN, or a dashboard session. An agent credential is denied with 403. Reads GitHub through the read-only GitHub App when MC_GITHUB_APP_ID and MC_GITHUB_APP_PRIVATE_KEY are set (one installation token per repo owner; an owner without the App is app_not_installed, its repos unavailable and skipped), otherwise with GH_TOKEN (or GITHUB_TOKEN). Runs the owner activity scan when the newest kind=activity snapshot is 15 minutes old or absent, then collects as many board-eligible repos (not gone, hidden, or owner-excluded unless pinned) as fit in 240 seconds, never-collected and oldest kind=tick snapshot first. One repo may take at most 90 s; one over its cap or failing is listed in sweep.skipped and the run moves on. No GitHub request runs past 260 s. Each repo is written as its own kind=tick snapshot with its own collected_at, or not at all. A search GitHub cannot answer is stored as null, never 0. Body: ok, activity { ran, repos, status }, sweep { collected, skipped, remaining, rate_limited }, elapsed_ms. An overlapping run returns ok true with skipped busy and does nothing. GET and POST behave the same; the body is ignored. Never returns a token.",
          security: cookieOrBearer,
          responses: {
            "200": jsonResponse("The tick result; skipped busy when another run holds the lock; or a demo no-op without a database.", { type: "object" }),
            ...flatErrors,
            "502": jsonResponse("GitHub refused the token (error github_auth), or no repo was collected because of a GitHub error. ok is false.", { type: "object" }),
            "503": jsonResponse("Neither the GitHub App variables nor GH_TOKEN / GITHUB_TOKEN is set (error github_token_missing).", { type: "object" }),
          },
        }),
        post: operation({
          operationId: "collectProgressPost",
          tags: ["progress"],
          summary: "Run one hosted progress-collector tick.",
          description:
            "Operator route for a scheduler; vercel.json runs it every 5 minutes. Authenticate with Bearer CRON_SECRET (Vercel Cron), MC_TOKEN, or a dashboard session. An agent credential is denied with 403. Reads GitHub through the read-only GitHub App when MC_GITHUB_APP_ID and MC_GITHUB_APP_PRIVATE_KEY are set (one installation token per repo owner; an owner without the App is app_not_installed, its repos unavailable and skipped), otherwise with GH_TOKEN (or GITHUB_TOKEN). Runs the owner activity scan when the newest kind=activity snapshot is 15 minutes old or absent, then collects as many board-eligible repos (not gone, hidden, or owner-excluded unless pinned) as fit in 240 seconds, never-collected and oldest kind=tick snapshot first. One repo may take at most 90 s; one over its cap or failing is listed in sweep.skipped and the run moves on. No GitHub request runs past 260 s. Each repo is written as its own kind=tick snapshot with its own collected_at, or not at all. A search GitHub cannot answer is stored as null, never 0. Body: ok, activity { ran, repos, status }, sweep { collected, skipped, remaining, rate_limited }, elapsed_ms. An overlapping run returns ok true with skipped busy and does nothing. GET and POST behave the same; the body is ignored. Never returns a token.",
          security: cookieOrBearer,
          responses: {
            "200": jsonResponse("The tick result; skipped busy when another run holds the lock; or a demo no-op without a database.", { type: "object" }),
            ...flatErrors,
            "502": jsonResponse("GitHub refused the token (error github_auth), or no repo was collected because of a GitHub error. ok is false.", { type: "object" }),
            "503": jsonResponse("Neither the GitHub App variables nor GH_TOKEN / GITHUB_TOKEN is set (error github_token_missing).", { type: "object" }),
          },
        }),
      },
      "/api/usage/collect": {
        get: operation({
          operationId: "collectProviderUsage",
          tags: ["usage"],
          summary: "Collect provider billing for the last 30 complete UTC days.",
          description:
            "Operator route for a scheduler. Authenticate with Bearer CRON_SECRET (Vercel Cron), MC_TOKEN, or a dashboard session. An agent credential is denied with 403. Runs each provider whose management credentials are set on the deployment (OpenRouter, xAI, Claude API) and stores its report; a provider with no credentials is skipped. Providers are independent. The response lists each provider with published, skipped, or failed and a fact count. It never carries a cost, a key, or a provider response. GET and POST behave the same; the body is ignored.",
          security: cookieOrBearer,
          responses: {
            "200": jsonResponse("ok and one result per provider; or a demo no-op without a database.", { type: "object" }),
            ...flatErrors,
            "502": jsonResponse("At least one configured provider failed. Same body, with ok false.", { type: "object" }),
          },
        }),
        post: operation({
          operationId: "collectProviderUsagePost",
          tags: ["usage"],
          summary: "Collect provider billing for the last 30 complete UTC days.",
          description:
            "Operator route for a scheduler. Authenticate with Bearer CRON_SECRET (Vercel Cron), MC_TOKEN, or a dashboard session. An agent credential is denied with 403. Runs each provider whose management credentials are set on the deployment (OpenRouter, xAI, Claude API) and stores its report; a provider with no credentials is skipped. Providers are independent. The response lists each provider with published, skipped, or failed and a fact count. It never carries a cost, a key, or a provider response. GET and POST behave the same; the body is ignored.",
          security: cookieOrBearer,
          responses: {
            "200": jsonResponse("ok and one result per provider; or a demo no-op without a database.", { type: "object" }),
            ...flatErrors,
            "502": jsonResponse("At least one configured provider failed. Same body, with ok false.", { type: "object" }),
          },
        }),
      },
      "/api/activity": {
        get: operation({
          operationId: "listActivity",
          tags: ["activity"],
          summary: "Write receipts and other events, newest first.",
          description:
            "Operator only. Authenticate with a dashboard session or MC_TOKEN. An agent credential is denied, including one with fleet:read. Same boundary as GET /api/traces. actor is an exact actor_id. kind is an exact event kind. since and until are inclusive ISO timestamps; a since later than until is 400 validation_failed. With no database the body is the in-memory demo event log (demo true), not a static sample, and the filters still apply. next_cursor is absent unless limit or cursor was passed.",
          security: operatorSessionOrMcToken,
          parameters: [
            query("actor", { type: "string" }, "Exact actor_id. Empty means no filter. Longer than 200 characters is 400."),
            query("kind", { type: "string" }, "Exact event kind. Empty means no filter. Anything other than 1 to 64 letters, digits, or _ . : - is 400."),
            query("since", { type: "string", format: "date-time" }, "Inclusive start. A value that is not an ISO timestamp is 400."),
            query("until", { type: "string", format: "date-time" }, "Inclusive end, through that millisecond. A value that is not an ISO timestamp, or a value before since, is 400."),
            listLimitParam(50),
            listCursor,
            listFields,
          ],
          responses: {
            "200": jsonResponse("demo and activity. next_cursor is absent unless limit or cursor was passed.", {
              type: "object",
              properties: {
                demo: { type: "boolean" },
                activity: { type: "array", items: { type: "object", properties: ACTIVITY_ITEM_PROPERTIES } },
                next_cursor: nextCursor,
              },
            }),
            ...flatErrors,
          },
        }),
      },
      "/api/traces": {
        get: operation({
          operationId: "listTraces",
          tags: ["traces"],
          summary: "Trace summaries, newest first.",
          security: cookieOrBearer,
          parameters: [
            query("agent", { type: "string" }, "Filter by agent id."),
            query("errors", { type: "string", enum: ["1"] }, "When 1, only traces with an error."),
            query("before", { type: "string", format: "date-time" }, "Return traces before this instant."),
            listLimitParam(50),
            listCursor,
            listFields,
          ],
          responses: {
            "200": jsonResponse("demo and traces. next_cursor is absent unless limit or cursor was passed.", {
              type: "object",
              properties: {
                demo: { type: "boolean" },
                traces: { type: "array", items: { type: "object" } },
                next_cursor: nextCursor,
              },
            }),
            ...flatErrors,
          },
        }),
      },
      "/api/traces/{traceId}": {
        get: operation({
          operationId: "getTrace",
          tags: ["traces"],
          summary: "Spans of one trace.",
          security: cookieOrBearer,
          parameters: [pathParam("traceId", "Trace id.")],
          responses: {
            "200": jsonResponse("demo and spans. Demo mode returns an empty list for an unknown id.", { type: "object" }),
            ...flatErrors,
            "404": jsonResponse("Unknown or pruned trace when a database is connected.", ref("Error")),
          },
        }),
      },
      "/api/v1/traces": {
        post: operation({
          operationId: "exportTraces",
          tags: ["traces"],
          summary: "OTLP/HTTP JSON trace export.",
          security: bearerOnly,
          requestBody: body({
            type: "object",
            description: "An OTLP export request. Protobuf is rejected.",
          }),
          responses: {
            "200": jsonResponse("OTLP partialSuccess.", { type: "object" }),
            "401": flatErrors["401"],
            "400": flatErrors["400"],
            "413": jsonResponse("The body is over 2 MB.", ref("Error")),
            "415": jsonResponse("The body is not JSON.", ref("Error")),
            "500": flatErrors["500"],
          },
        }),
      },
      "/api/skills": {
        get: operation({
          operationId: "listSkills",
          tags: ["skills"],
          summary: "List mirrored skills.",
          description:
            "Agent credentials need skills:read. runtime filters to skills compatible with that runtime. An unknown runtime is 400 validation_failed. q matches name and description, case-insensitive. category is an exact case-insensitive match on the stored category. The value uncategorized matches a null category. The taxonomy is not enforced. Each skill includes category (string or null) and tags (string array), plus lastScheduledAt and nextDueAt (ISO strings or null). Removed skills are omitted. With no database the body is demo true and a fixture list.",
          security: cookieOrBearer,
          parameters: [
            query("runtime", { type: "string", enum: [...RUNTIMES] }, "Compatible runtime. Omit to return every skill."),
            query("q", { type: "string" }, "Case-insensitive match on name and description."),
            query("category", { type: "string" }, "Exact category, case-insensitive. uncategorized matches a null category."),
          ],
          responses: {
            "200": jsonResponse("demo, upstream, and skills. List runtimes is an array of names. Each skill has category and tags.", { type: "object" }),
            ...flatErrors,
          },
        }),
      },
      "/api/skills/pointers": {
        get: operation({
          operationId: "getSkillPointers",
          tags: ["skills"],
          summary: "The AGENTS.md pointer block for a lane.",
          description:
            "Agent credentials need skills:read. Returns the block between <!-- ak-skills:begin --> and <!-- ak-skills:end --> for skills whose trigger is auto_inject, which match runtime, and whose scope admits lane. lane and runtime are required; a bad value is 400 validation_failed. empty is true and block is \"\" when nothing matches. format=text returns the block as text/plain, or an empty body.",
          security: cookieOrBearer,
          parameters: [
            query("lane", { type: "string" }, "Lane name. Selected-scope skills match only an exact lane.", { required: true }),
            query("runtime", { type: "string", enum: [...RUNTIMES] }, "Runtime that will read the file.", { required: true }),
            query("format", { type: "string", enum: ["json", "text"] }, "json (default) or text."),
          ],
          responses: {
            "200": {
              description: "json: demo, lane, runtime, empty, and block. text: the block, or an empty body.",
              content: { ...jsonResponse("", { type: "object" }).content as Json, ...textResponse("").content as Json },
            },
            ...flatErrors,
          },
        }),
        post: operation({
          operationId: "applySkillPointers",
          tags: ["skills"],
          summary: "Apply the pointer block to an AGENTS.md text.",
          description:
            "Agent credentials need skills:read. Nothing is stored and no file is written. The block is inserted at the end, replaced in place, or removed when empty. Text outside the markers is preserved, CRLF is kept, and a second run changes nothing. agents_md omitted or null means the file does not exist: content is null when there is nothing to write. An unpaired or nested marker in agents_md is 400 validation_failed.",
          security: cookieOrBearer,
          requestBody: body({
            type: "object",
            required: ["lane", "runtime"],
            properties: {
              lane: { type: "string" },
              runtime: { type: "string", enum: [...RUNTIMES] },
              agents_md: { type: ["string", "null"] },
            },
          }),
          responses: {
            "200": jsonResponse("demo, lane, runtime, empty, changed, and content (string or null).", { type: "object" }),
            ...flatErrors,
          },
        }),
      },
      "/api/skill-bundles": {
        get: operation({
          operationId: "exportSkills",
          tags: ["skills"],
          summary: "Download a skill tree for one runtime.",
          description:
            "Operator only. Authenticate with a dashboard session or MC_TOKEN. An agent credential is denied, including one with skills:read or skills:write. runtime is required and is claude, codex, grok, hermes, mini, or nemoclaw. lane is optional. Visibility is the list_skills check. Trigger off is omitted. A trigger other than off, on_request, auto_inject, or scheduled is treated as off and listed with reason invalid trigger. A selected scope is omitted unless lane is set and admits it. category and q match list_skills. The body is a gzip-compressed tar. Paths are relative. The directory is the skill id, which is the upstream directory slug. The frontmatter name is a display string and may differ. The folder is the id. Category is a Hermes folder only. Claude, Codex, Grok, mini, and NemoClaw leave category out of the path, so a category value does not omit the skill for those runtimes. NemoClaw uses .agents/skills/<id>/SKILL.md. Its frontmatter is name and description, plus license, user_invocable, and metadata.author or metadata.tags only when the stored file already has them. A Hermes category or a skill id that does not already match ^[a-z0-9][a-z0-9-_]*$ is omitted and listed. The stored text is left as it is. When two skills would write one archive path, every one of those skills is omitted and listed. A reference that is unsafe, that collides case-insensitively, or that does not fit a ustar name and prefix is omitted and listed with its path, and the skill is still exported. A skill whose SKILL.md cannot be written is omitted as a whole. Each omission is {skill, path?, reason}. When the list is not empty, manifest.json at the archive root contains every entry. The x-ak-skipped header carries count, the first 20 entries, and the text see manifest.json. The header is at most 4 KB. The archive contains each path once. A skill with no category is under uncategorized/ in the Hermes layout. hermes uses <category>/<id>/SKILL.md. With no database the archive is the demo fixture under the same rules. A repeated runtime, lane, category, or q is 400 validation_failed.",
          security: operatorSessionOrMcToken,
          parameters: [
            query("runtime", { type: "string", enum: [...RUNTIMES] }, "Runtime the tree is rendered for.", { required: true }),
            query("lane", { type: "string" }, "When omitted, skills whose scope is selected are omitted."),
            query("category", { type: "string" }, "Exact category, case-insensitive. uncategorized matches a null category."),
            query("q", { type: "string" }, "Case-insensitive match on the skill id and the description."),
          ],
          responses: {
            "200": {
              description: "gzip-compressed tar of the rendered tree. x-ak-demo is true when no database is configured.",
              content: { "application/gzip": { schema: { type: "string", contentEncoding: "gzip" } } },
            },
            ...flatErrors,
          },
        }),
      },
      "/api/skills/sync": {
        post: operation({
          operationId: "syncSkills",
          tags: ["skills"],
          summary: "Mirror skill sources from GitHub.",
          description:
            "Operator route. An agent credential is denied. Omit the body, or send {trigger:manual}, for a manual run. A scheduler sends {trigger:scheduled} with MC_TOKEN. status in the body is ok, failed, or busy. failed means a source or a SKILL.md could not be evaluated. It is not a deletion. busy writes nothing. With no database the body is a no-op note and no sync is claimed. errors entries have source, message, and severity (fatal or notice). Fatal entries come first. A skipped reference or an ignored runtime name is a notice and does not by itself fail the run. A single-line strict JSON object in frontmatter is accepted.",
          security: cookieOrBearer,
          requestBody: body({
            type: "object",
            properties: { trigger: { type: "string", enum: ["manual", "scheduled"] } },
          }),
          responses: {
            "200": jsonResponse("Sync result, or a demo no-op.", { type: "object" }),
            ...flatErrors,
          },
        }),
      },
      "/api/skills/schedule/tick": {
        post: operation({
          operationId: "tickSkillSchedule",
          tags: ["skills"],
          summary: "Queue a task for each scheduled skill that is due.",
          description:
            "Operator route. An agent credential is denied, including one with skills:write. An external scheduler calls it every minute with MC_TOKEN. The body is ignored. For each skill whose trigger is scheduled and whose cron (UTC) has a due minute in the catch-up window, it queues one task titled Run scheduled skill <id>. A connected agent claims the task and calls run_skill. Agent Kontrol never runs the skill. The task is keyed on the skill and the due minute, so a repeated tick queues nothing. A skill is skipped while its previous scheduled task is still queued, claimed, running, or in review. Due minutes with no task are folded into the next one and counted in missed. items[].reason is previous_open, already_scheduled, duplicate, or no_runtime. With no database the body is a no-op note.",
          security: cookieOrBearer,
          responses: {
            "200": jsonResponse("ok, now, scheduled, queued, skipped, and items; or a demo no-op.", { type: "object" }),
            ...flatErrors,
          },
        }),
      },
      "/api/skills/drift": {
        post: operation({
          operationId: "reportSkillDrift",
          tags: ["skills"],
          summary: "Report skills present on a machine.",
          description:
            "Operator route. An agent credential is denied. The server does not read the machine. sha is the SHA-256 hex of the SKILL.md bytes. An empty skills array means the directory was read and was empty.",
          security: cookieOrBearer,
          requestBody: body({
            type: "object",
            required: ["host", "dir", "skills"],
            properties: {
              host: { type: "string" },
              dir: { type: "string" },
              skills: {
                type: "array",
                items: {
                  type: "object",
                  required: ["name", "sha"],
                  properties: { name: { type: "string" }, sha: { type: "string" } },
                },
              },
            },
          }),
          responses: {
            "200": jsonResponse("This report compared with the mirror. driftCount is the finding count for this host and dir.", { type: "object" }),
            ...flatErrors,
          },
        }),
      },
      "/api/skills/{id}": {
        get: operation({
          operationId: "getSkill",
          tags: ["skills"],
          summary: "One skill, its body, and recent runs.",
          description:
            "Agent credentials need skills:read. runtimes is an object of booleans, not the array used by the list. category is a string or null. tags is an array of strings. Both come from SKILL.md and are not checked against a vocabulary. lastScheduledAt is the newest slot the scheduler queued, or null. nextDueAt is the next due minute in UTC for a scheduled skill, or null. triggers status is done when the run ended, running inside the stall window, and stalled after it. outcome carries done or failed. Unknown id is 404.",
          security: cookieOrBearer,
          parameters: [pathParam("id", "Skill id. The directory slug.")],
          responses: {
            "200": jsonResponse("The skill. Demo mode returns the fixture or 404.", { type: "object" }),
            ...flatErrors,
            "404": jsonResponse("Unknown or removed skill.", ref("Error")),
          },
        }),
        patch: operation({
          operationId: "patchSkillSettings",
          tags: ["skills"],
          summary: "Set trigger, scope, and schedule.",
          description:
            "Operator route. An agent credential is denied. trigger is off, on_request, auto_inject, or scheduled. scope.mode all stores lanes as an empty array. selected requires at least one lane. scheduled requires a five-field cron. Any other trigger clears schedule. Unknown keys are 400. dry_run is not accepted. With no database the body is a no-op note and the id is not looked up.",
          security: cookieOrBearer,
          parameters: [pathParam("id", "Skill id.")],
          requestBody: body({
            type: "object",
            properties: {
              trigger: { type: "string", enum: ["off", "on_request", "auto_inject", "scheduled"] },
              scope: { type: "object" },
              schedule: { type: ["string", "null"] },
            },
          }),
          responses: {
            "200": jsonResponse("The updated skill, or a demo no-op.", { type: "object" }),
            ...flatErrors,
            "404": jsonResponse("Unknown or removed skill when a database is connected.", ref("Error")),
          },
        }),
      },
      "/api/watch/beat": {
        post: operation({
          operationId: "postWatchBeat",
          tags: ["watch"],
          summary: "Store one host liveness beat.",
          description:
            "Verified akc_ credential with watch:write only. MC_TOKEN, the dashboard session, an OAuth access token, and a dev-open caller are 401. A valid credential without watch:write is 403 insufficient_scope. The credential store being unreachable is 503 credential_store_unavailable. WATCH_SOURCE_CREDENTIAL_IDS_JSON must map the body's source to this credential's row id; a missing, empty, or otherwise invalid map is 503, and a credential bound to a different source is 403 with no write. Content-Type must be the single media type application/json, optionally with parameters (415 for a missing value, a comma, or any other type). The body is measured before parsing and rejected at 413 above 8 KiB; Content-Length is not trusted. received_at and age_s are rejected. beat_at is the sender's instant and may be old or in the future. received_at and age_s come from the database on read. No database is 503, never a demo ack.",
          security: [{ agentCredential: [] }],
          requestBody: body(ref("WatchBeatWrite")),
          responses: {
            "200": jsonResponse("The beat replaced the row for that source.", {
              type: "object",
              required: ["ok"],
              properties: { ok: { type: "boolean", const: true } },
            }),
            ...flatErrors,
            "413": jsonResponse("The body is larger than 8 KiB.", ref("Error")),
            "415": jsonResponse("Content-Type is not application/json.", ref("Error")),
            "429": jsonResponse("The credential's per-minute or per-UTC-day request quota is used. rate_limited, retryable true, with Retry-After seconds.", ref("Error")),
            "503": jsonResponse(
              "The credential store is unreachable, source binding is not configured, or the beat table is unavailable.",
              ref("Error"),
            ),
          },
        }),
      },
      "/api/watch/beats": {
        get: operation({
          operationId: "listWatchBeats",
          tags: ["watch"],
          summary: "List host liveness beats.",
          description:
            "Verified akc_ credential with watch:read only. MC_TOKEN, the dashboard session, an OAuth access token, and a dev-open caller are 401. A valid credential without watch:read is 403 insufficient_scope. No source binding. age_s is the database clock minus received_at. Cache-Control is no-store. With no database, or when the query fails, the response is 503. It is not an empty list and not demo data. An empty beats array means the table was read and has no rows.",
          security: [{ agentCredential: [] }],
          responses: {
            "200": jsonResponse("Rows ordered by source. Cache-Control: no-store.", {
              type: "object",
              required: ["beats"],
              properties: { beats: { type: "array", items: ref("WatchBeat") } },
            }),
            ...flatErrors,
            "429": jsonResponse("The credential's per-minute or per-UTC-day request quota is used. rate_limited, retryable true, with Retry-After seconds.", ref("Error")),
            "503": jsonResponse("The credential store or the beat table is unavailable.", ref("Error")),
          },
        }),
      },
      "/api/sweep/cron": {
        get: operation({
          operationId: "runSweepScheduled",
          tags: ["sweep"],
          summary: "Run the absence sweeper once, for Vercel Cron.",
          description:
            "vercel.json calls it every 5 minutes, because Vercel Cron sends GET and GET /api/sweep is read-only status. Authenticate with Bearer CRON_SECRET (Vercel Cron), MC_TOKEN, or a dashboard session; an agent credential is refused. Runs exactly what POST /api/sweep runs and returns the same body. Overlapping runs are safe: each check takes a transaction advisory lock, so an event is still emitted once per condition. Without a database it answers ok true with demo true and runs nothing.",
          security: cookieOrBearer,
          responses: {
            "200": jsonResponse("The run completed (read each check's state), or a demo no-op without a database.", { type: "object" }),
            ...flatErrors,
          },
        }),
      },
      "/api/sweep": {
        get: operation({
          operationId: "getSweepStatus",
          tags: ["sweep"],
          summary: "Read-only sweeper status: registrations, active latches, and the Paused section.",
          description:
            "Never writes. Every list is bounded and says when it is partial; more than 1000 scheduler jobs makes paused unmeasured rather than a partial count. Same access as the brief: the dashboard session, MC_TOKEN, or an agent credential with progress:read. Each part fails on its own: consumers or latches null with a line in errors, and paused.measured false. scripts/morning-brief.sh prints paused from this route when it cannot use GET /api/brief.",
          security: cookieOrBearer,
          responses: {
            "200": jsonResponse("Status at one database instant.", {
              type: "object",
              required: ["generated_at", "consumers", "consumers_truncated", "latches", "latches_truncated", "paused", "errors"],
              properties: {
                generated_at: { type: "string", format: "date-time" },
                consumers: { type: ["array", "null"], items: { type: "object", additionalProperties: true }, description: "At most 200." },
                consumers_truncated: { type: "boolean", description: "True when more consumers exist; the list is partial and errors says so." },
                latches: { type: ["array", "null"], items: { type: "object", additionalProperties: true }, description: "Active latches, at most 500." },
                latches_truncated: { type: "boolean", description: "True when more active latches exist; the list is partial and errors says so." },
                paused: ref("PausedSection"),
                errors: { type: "array", items: { type: "string" } },
              },
            }),
            "401": jsonResponse("The credential is missing or not valid.", ref("Error")),
            "403": jsonResponse("An agent credential does not have progress:read.", ref("Error")),
            "500": jsonResponse("The status read failed. internal_error, without the exception text.", ref("Error")),
            "503": jsonResponse("setup_required: no database.", ref("Error")),
          },
        }),
        post: operation({
          operationId: "runSweep",
          tags: ["sweep"],
          summary: "Run the absence sweeper once.",
          description:
            `Only MC_TOKEN or the signed-in dashboard. An agent credential, an OAuth token, and a dev-open caller are refused. The body is ignored: there is no caller clock. Each check (${SWEEP_CONDITIONS.join(", ")}) runs in its own transaction with its own lock and one database instant, and reports firing, clear, held, unknown, or not_configured. A failed check is unknown with an error and does not stop the others. A firing condition writes one gh_events row at once and again only 12 hours after its last emission while it holds; a clear writes one <condition>-cleared row; unknown writes nothing and leaves the latch as it was. Delivery ids are sweep:<condition>:<entity digest>:e<episode>:s<seq> (cleared: sweep:<condition>-cleared:<digest>:e<episode>), so a retried or concurrent run cannot write a row twice. Retention then deletes inbox rows received more than ${RETENTION_DAYS} days ago in bounded batches. No notification is sent and no work is queued.`,
          security: operatorSessionOrMcToken,
          responses: {
            "200": jsonResponse("The run completed. Read each check's state.", ref("SweepRun")),
            "401": jsonResponse("No valid credential, including a dev-open caller with no credential.", ref("Error")),
            "403": jsonResponse("trusted_writer_required, or insufficient_scope for an agent credential.", ref("Error")),
            "500": jsonResponse("internal_error, without the exception text.", ref("Error")),
            "503": jsonResponse("setup_required: no database.", ref("Error")),
          },
        }),
      },
      "/api/sweep/queues": {
        get: operation({
          operationId: "getSweepQueues",
          tags: ["sweep"],
          summary: "Read-only pr_review ready queues: the current projection row per queue id.",
          description:
            "Never writes. The query string must be exactly classification=pr_review; a missing, repeated, array-style (classification[]), padded, or other value is 400 validation_failed. Same access as GET /api/sweep: the dashboard session, MC_TOKEN, or an agent credential with progress:read. Returns one row per sweep_queues projection row with classification pr_review, sorted by queue; historical sweep_observations rows are never selected and producer configuration is never read, so a queue id with no projection row is not listed. Age and staleness are computed from one database instant.",
          security: cookieOrBearer,
          parameters: [{ name: "classification", in: "query", required: true, schema: { type: "string", enum: ["pr_review"] } }],
          responses: {
            "200": jsonResponse("Current rows.", {
              type: "object",
              additionalProperties: false,
              required: ["queues"],
              properties: { queues: { type: "array", items: ref("SweepPrReviewQueueRow") } },
            }),
            "400": jsonResponse("validation_failed: classification must be pr_review.", ref("Error")),
            "401": jsonResponse("The credential is missing or not valid.", ref("Error")),
            "403": jsonResponse("An agent credential does not have progress:read.", ref("Error")),
            "500": jsonResponse("The read failed. internal_error, without the exception text.", ref("Error")),
            "503": jsonResponse("setup_required: no database. Never an empty list.", ref("Error")),
          },
        }),
      },
      "/api/sweep/prs": {
        get: operation({
          operationId: "getSweepPrBlockers",
          tags: ["sweep"],
          summary: "Read-only PR-blocker read model: one record per observed open PR, with each repository's coverage.",
          description:
            "Never writes and never calls GitHub. Same access as GET /api/sweep: the dashboard session, MC_TOKEN, or an agent credential with progress:read. Derived at one database instant from the stored PR snapshot (sweep_prs, sweep_pr_sources) and the pr_review queue projection, joined on repository, PR number and full head SHA, for the board-eligible repositories (not gone, hidden, or owner-excluded unless pinned). The snapshot's source rows and PR rows are read in one statement. One call returns every PR in a fixed number of queries. Evidence at another head never clears the current one, and a queue entry never establishes approval. sweep_observations and gh_events are never read.",
          security: cookieOrBearer,
          responses: {
            "200": jsonResponse("The model.", ref("PrBlockerModel")),
            "401": jsonResponse("The credential is missing or not valid.", ref("Error")),
            "403": jsonResponse("An agent credential does not have progress:read.", ref("Error")),
            "500": jsonResponse("The read failed. internal_error, without the exception text.", ref("Error")),
            "503": jsonResponse("setup_required: no database. Never an empty list.", ref("Error")),
          },
        }),
      },
      "/api/sweep/consumers": {
        post: operation({
          operationId: "registerSweepConsumer",
          tags: ["sweep"],
          summary: "Register or update one consumer for consumer-silent.",
          description:
            "Only MC_TOKEN or the signed-in dashboard. There are no implicit registrations; an empty registry makes consumer-silent not_configured. Validated before any write; unknown fields are rejected. registered_at is set on the first registration and never moved: a never-seen consumer gets max_silence_hours of grace from it. Send enabled false to retire a consumer. The registration and its audit row commit together.",
          security: operatorSessionOrMcToken,
          requestBody: body(ref("SweepConsumer")),
          responses: {
            "200": jsonResponse("Stored.", {
              type: "object",
              properties: {
                ok: { type: "boolean", const: true },
                id: { type: "string" },
                registered_at: { type: "string", format: "date-time" },
                created: { type: "boolean" },
                consumer: ref("SweepConsumer"),
              },
            }),
            "400": jsonResponse("invalid_json, or validation_failed with fields.", ref("Error")),
            "401": jsonResponse("No valid credential, including a dev-open caller with no credential.", ref("Error")),
            "403": jsonResponse("trusted_writer_required, or insufficient_scope for an agent credential.", ref("Error")),
            "500": jsonResponse("internal_error, without the exception text.", ref("Error")),
            "503": jsonResponse("setup_required: no database.", ref("Error")),
          },
        }),
      },
      "/api/events/consumers": {
        post: operation({
          operationId: "registerEventConsumer",
          tags: ["events"],
          summary: "Bind a stream consumer to one credential and explicit filters.",
          description: "Operator-only registration or reconfiguration. The credential must be active and have events:read. Reconfiguration fences existing connections by incrementing the durable generation. No agent credential, OAuth token, or dev-open caller may register or widen a binding. The body is at most 16 KiB of UTF-8 JSON; unknown fields are refused.",
          security: [{ mcToken: [] }, { cookieAuth: [] }],
          requestBody: body({
            type: "object", additionalProperties: false,
            required: ["id", "credential_id", "repos", "event_types"],
            properties: {
              id: { type: "string", pattern: CONSUMER_ID.source, maxLength: 64 },
              credential_id: { type: "string", pattern: "^[A-Za-z0-9_-]+(?![\\s\\S])", maxLength: 100 },
              repos: { type: "array", minItems: 1, maxItems: 50, items: { type: "string", pattern: "^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}(?![\\s\\S])" } },
              event_types: { type: "array", minItems: 1, maxItems: 32, items: { type: "string", pattern: "^[a-z][a-z0-9_.-]{0,63}(?![\\s\\S])" } },
              enabled: { type: "boolean", default: true },
            },
          }),
          responses: {
            "200": jsonResponse("Binding stored. Duplicate filter values are collapsed.", {
              type: "object", required: ["ok", "consumer"],
              properties: { ok: { const: true }, consumer: { type: "object", additionalProperties: true } },
            }),
            "400": jsonResponse("Invalid JSON, registration, or ineligible credential.", ref("StreamError")),
            "401": jsonResponse("A valid operator credential is required.", ref("StreamError")),
            "403": jsonResponse("Only MC_TOKEN or the dashboard session may register a consumer.", ref("StreamError")),
            "409": jsonResponse("credential_already_bound: another consumer already uses this credential, including concurrent registrations.", ref("StreamError")),
            "413": jsonResponse("The body is larger than 16 KiB.", ref("StreamError")),
            "503": jsonResponse("The database is not configured or the binding could not be stored.", ref("StreamError")),
          },
        }),
      },
      "/api/events/stream": {
        get: operation({
          operationId: "streamConsumerEvents",
          tags: ["events"],
          summary: "Replay and tail the registered consumer's inbox events over SSE.",
          description: `Requires an active akc_ credential with events:read bound to the named consumer. MC_TOKEN, sessions, OAuth, query credentials and open-demo access are refused. Every database batch rechecks credential, enabled binding, filters and generation. Events have event: github and JSON {id,event,payload}; id is consumer:decimal-bigint. Ordering uses the bigint column, not its text representation. A short bounded SHARE lock prevents a late-committing low sequence id being skipped. Delivery is at least once; consumers deduplicate and reconcile. A new connection fences the previous generation. Missing retained cursors emit cursor_expired without an id; stale generations emit superseded; sanitized failures emit stream_error. Heartbeat comments arrive every ${STREAM_HEARTBEAT_MS / 1000}s when the reader is making progress. The server closes at ${STREAM_LIFETIME_MS / 1000}s; reconnect with the last complete event id. Frames are bounded to ${STREAM_FRAME_MAX} bytes. Control data for stream_error, cursor_expired, and superseded includes code, cause, fix, and retryable. A superseded consumer reconnects only after the newer stream is gone. Scope-authorized requests count against the credential quota before binding/cursor validation; stream polls and heartbeats do not each consume another request.`,
          security: [{ agentCredential: [] }],
          parameters: [
            query("consumer", { type: "string", pattern: CONSUMER_ID.source, maxLength: 64 }, "Exactly one registered consumer id.", { required: true }),
            query("since", { type: "string", maxLength: 85 }, "Optional consumer:decimal-id cursor, no larger than PostgreSQL's signed bigint maximum. Starts at zero when absent. Must agree with Last-Event-ID when both are nonempty."),
            { name: "Last-Event-ID", in: "header", required: false, schema: { type: "string", maxLength: 85 }, description: "Reconnect cursor. Ignored only when since is explicitly provided; conflicting nonempty values are refused." },
          ],
          responses: {
            "200": { description: "Bounded event stream. Cache-Control: no-store, no-transform. Control frames require reconciliation; they do not invent a cursor.", content: { "text/event-stream": { schema: { type: "string" } } } },
            "400": jsonResponse("Malformed consumer/cursor, duplicate parameters, or conflicting cursors.", ref("StreamError")),
            "401": jsonResponse("Missing or invalid akc_ bearer credential.", ref("StreamError")),
            "403": jsonResponse("Missing scope, mismatched/disabled binding, or foreign cursor.", ref("StreamError")),
            "409": jsonResponse("This generation was superseded before headers were sent.", ref("StreamError")),
            "429": jsonResponse("Credential request quota used. Honor Retry-After before reconnecting.", ref("StreamError")),
            "503": jsonResponse("The stream store is not configured or unavailable. No healthy empty stream is invented.", ref("StreamError")),
          },
        }),
      },
      "/api/webhooks/github": {
        post: operation({
          operationId: "postGithubWebhook",
          tags: ["webhooks"],
          summary: "Store one signed GitHub webhook delivery in gh_events.",
          description:
            `The signature is the only credential. Checks run in this order: MC_GITHUB_WEBHOOK_SECRET unset or blank is 503 not_configured; a missing or malformed X-Hub-Signature-256 is 401; the body is read from the stream and is 413 above ${GH_WEBHOOK_BODY_MAX_BYTES} bytes (Content-Length is not trusted); an HMAC that does not match the raw body bytes is 401; a bad X-GitHub-Event or X-GitHub-Delivery header is 400 validation_failed; a body that is not UTF-8 JSON is 400 invalid_json. Every one of those writes nothing and runs no SQL. A signed ping is 200. A signed event outside the accepted list is 202 and is not stored. An accepted event whose payload is not an object or lacks its required fields is 400 validation_failed. A new delivery is 200 with stored true and the row id. A delivery id already stored is 200 with duplicate true and the row is not changed. No database is 503 setup_required; a failed insert is 503 internal_error. Both are retryable and neither is a stored receipt. Delivery ids starting with sweep: are reserved and rejected.`,
          security: [{ githubWebhookSignature: [] }],
          parameters: [
            {
              name: "X-GitHub-Event",
              in: "header",
              required: true,
              schema: { type: "string", pattern: "^[a-z][a-z_]{0,63}$" },
              description: `Stored when one of ${GH_ACCEPTED_EVENTS.join(", ")}. ping is 200. Others are 202.`,
            },
            {
              name: "X-GitHub-Delivery",
              in: "header",
              required: true,
              schema: { type: "string", pattern: "^[A-Za-z0-9-]{1,128}$" },
              description: "GitHub's delivery GUID. The dedupe key.",
            },
          ],
          requestBody: body({ type: "object", additionalProperties: true, description: "The GitHub webhook payload, signed as sent." }),
          responses: {
            "200": jsonResponse("ping, a stored delivery, or a duplicate.", {
              type: "object",
              required: ["ok", "delivery_id"],
              properties: {
                ok: { type: "boolean", const: true },
                stored: { type: "boolean" },
                duplicate: { type: "boolean" },
                id: { type: "string", description: "gh_events.id as a decimal string. Present when stored is true." },
                event: { type: "string" },
                delivery_id: { type: "string" },
              },
            }),
            "202": jsonResponse("A signed event that is not in the accepted list. Not stored.", {
              type: "object",
              required: ["ok", "ignored", "event", "delivery_id"],
              properties: {
                ok: { type: "boolean", const: true },
                ignored: { type: "boolean", const: true },
                event: { type: "string" },
                delivery_id: { type: "string" },
              },
            }),
            "400": jsonResponse("invalid_json, or validation_failed for a header or payload field.", ref("Error")),
            "401": jsonResponse("X-Hub-Signature-256 is missing, malformed, or does not match the body.", ref("Error")),
            "413": jsonResponse(`The body is larger than ${GH_WEBHOOK_BODY_MAX_BYTES} bytes.`, ref("Error")),
            "503": jsonResponse("not_configured (no secret), setup_required (no database), or internal_error (the insert failed). Redeliver.", ref("Error")),
          },
        }),
      },
      "/api/{transport}": {
        get: operation({
          operationId: "mcpListen",
          tags: ["mcp"],
          summary: "MCP listen. Tool names are documented in docs/MCP.md.",
          security: bearerOnly,
          parameters: [
            pathParam("transport", "mcp is the streamable HTTP endpoint. sse and message are the legacy SSE transport.", {
              type: "string",
              enum: ["mcp", "sse", "message"],
            }),
          ],
          responses: {
            "200": textResponse("Event stream, when the transport supports it."),
            "401": jsonResponse("Missing or invalid bearer. Includes WWW-Authenticate.", { type: "object" }),
            "405": jsonResponse("This method is not used on that transport.", { type: "object" }),
          },
        }),
        post: operation({
          operationId: "mcpPost",
          tags: ["mcp"],
          summary: "MCP JSON-RPC message.",
          description: "A missing bearer is 401 with WWW-Authenticate. Tool names are not repeated here.",
          security: bearerOnly,
          parameters: [
            pathParam("transport", "Use mcp.", { type: "string", enum: ["mcp", "sse", "message"] }),
          ],
          requestBody: body({
            type: "object",
            description: "A JSON-RPC request or a batch.",
          }),
          responses: {
            "200": jsonResponse("JSON-RPC result, often as text/event-stream.", { type: "object" }),
            "401": jsonResponse("Missing or invalid bearer. Includes WWW-Authenticate.", { type: "object" }),
            "403": jsonResponse("The credential cannot call that tool.", { type: "object" }),
          },
        }),
        delete: operation({
          operationId: "mcpDelete",
          tags: ["mcp"],
          summary: "MCP session delete.",
          security: bearerOnly,
          parameters: [
            pathParam("transport", "Use mcp.", { type: "string", enum: ["mcp", "sse", "message"] }),
          ],
          responses: {
            "200": jsonResponse("Session ended.", { type: "object" }),
            "401": jsonResponse("Missing or invalid bearer. Includes WWW-Authenticate.", { type: "object" }),
            "405": jsonResponse("This method is not used on that transport.", { type: "object" }),
          },
        }),
      },
    },
  };
}
