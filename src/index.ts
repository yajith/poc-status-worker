import { getConfig } from "./config.js";
import {
  determineAffectedComponents,
  computeExpected,
} from "./path-analysis.js";
import {
  getInstallationToken,
  getPRChangedFiles,
  createCheckRun,
} from "./github.js";
import { verifyOIDCToken } from "./oidc.js";
import { CheckCoordinator } from "./state.js";
import type { CallbackPayload } from "./config.js";

// Re-export the Durable Object class — required by Wrangler
export { CheckCoordinator };

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

export interface Env {
  CHECK_COORDINATOR: DurableObjectNamespace;
  GITHUB_APP_ID: string;
  GITHUB_APP_PRIVATE_KEY: string; // base64-encoded PEM
  GITHUB_WEBHOOK_SECRET: string;
  GITHUB_INSTALLATION_ID: string;
  ALLOWED_REPO_OWNER: string;
  ALLOWED_REPO_NAME: string;
  ENVIRONMENT: string;
}

// ---------------------------------------------------------------------------
// Webhook payload types (minimal — only fields we use)
// ---------------------------------------------------------------------------

interface PullRequestPayload {
  action: string;
  installation?: { id: number };
  pull_request: {
    number: number;
    draft: boolean;
    head: { sha: string };
  };
  repository: {
    full_name: string;
  };
}

// ---------------------------------------------------------------------------
// Worker entry point
// ---------------------------------------------------------------------------

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return new Response("OK", { status: 200 });
    }

    if (request.method === "POST" && url.pathname === "/webhook") {
      return handleWebhook(request, env, ctx);
    }

    if (request.method === "POST" && url.pathname === "/callback") {
      return handleCallback(request, env, url);
    }

    return new Response("Not Found", { status: 404 });
  },
};

// ---------------------------------------------------------------------------
// Webhook handler
// ---------------------------------------------------------------------------

async function handleWebhook(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  const body = await request.text();

  // Verify HMAC signature before parsing
  if (
    !(await verifyWebhookSignature(body, request.headers, env.GITHUB_WEBHOOK_SECRET))
  ) {
    console.warn(JSON.stringify({ event: "webhook_signature_invalid" }));
    return new Response("Unauthorized", { status: 401 });
  }

  const event = request.headers.get("X-GitHub-Event");
  if (event !== "pull_request") {
    return new Response("OK", { status: 200 });
  }

  let payload: PullRequestPayload;
  try {
    payload = JSON.parse(body) as PullRequestPayload;
  } catch {
    return new Response("Bad Request", { status: 400 });
  }

  const action = payload.action;
  if (!["opened", "synchronize", "reopened", "ready_for_review"].includes(action)) {
    return new Response("OK", { status: 200 });
  }

  // Draft PRs cannot be merged — skip until ready_for_review
  if (payload.pull_request.draft && action !== "ready_for_review") {
    return new Response("OK", { status: 200 });
  }

  // Validate repository
  const repoFullName = payload.repository.full_name;
  const expectedRepo = `${env.ALLOWED_REPO_OWNER}/${env.ALLOWED_REPO_NAME}`;
  if (repoFullName !== expectedRepo) {
    console.warn(
      JSON.stringify({ event: "unexpected_repo", repoFullName })
    );
    return new Response("Forbidden", { status: 403 });
  }

  console.log(
    JSON.stringify({
      event: "webhook_received",
      action,
      sha: payload.pull_request.head.sha,
      pr: payload.pull_request.number,
      repo: repoFullName,
    })
  );

  // Ack immediately; do the work in the background
  ctx.waitUntil(orchestratePR(payload, env));

  return new Response("OK", { status: 200 });
}

// ---------------------------------------------------------------------------
// Core orchestration logic
// ---------------------------------------------------------------------------

async function orchestratePR(
  payload: PullRequestPayload,
  env: Env
): Promise<void> {
  const sha = payload.pull_request.head.sha;
  const prNumber = payload.pull_request.number;
  const repoFullName = payload.repository.full_name;
  // Prefer installation ID from webhook payload; fall back to configured secret
  const installationId =
    payload.installation?.id !== undefined
      ? String(payload.installation.id)
      : env.GITHUB_INSTALLATION_ID;

  try {
    const token = await getInstallationToken(env, installationId);
    const changedFiles = await getPRChangedFiles(token, repoFullName, prNumber);
    const config = getConfig();
    const affectedComponents = determineAffectedComponents(changedFiles, config);

    console.log(
      JSON.stringify({
        event: "pr_analysed",
        sha,
        pr: prNumber,
        changedFiles: changedFiles.length,
        affectedComponents,
      })
    );

    for (const category of config.requiredCategories) {
      const expected = computeExpected(affectedComponents, category, config);
      const doKey = `${repoFullName}:${sha}:${category}`;
      const doId = env.CHECK_COORDINATOR.idFromName(doKey);
      const coordinator = env.CHECK_COORDINATOR.get(doId);

      if (expected.size === 0) {
        // No capable component affected → auto-skip
        console.log(
          JSON.stringify({
            event: "auto_skip",
            category,
            sha,
            affectedComponents,
          })
        );

        await coordinator.fetch(
          new Request("http://do/skip", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sha,
              category,
              repoFullName,
              installationId,
              token,
            }),
          })
        );
      } else {
        // At least one component expected to report
        const expectedObj = Object.fromEntries(expected);

        console.log(
          JSON.stringify({
            event: "check_initialising",
            category,
            sha,
            expected: expectedObj,
          })
        );

        await coordinator.fetch(
          new Request("http://do/init", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              sha,
              category,
              repoFullName,
              installationId,
              expected: expectedObj,
              token,
            }),
          })
        );
      }
    }
  } catch (err) {
    console.error(
      JSON.stringify({
        event: "orchestrate_error",
        sha,
        pr: prNumber,
        error: String(err),
      })
    );
  }
}

// ---------------------------------------------------------------------------
// Callback handler (Option A — workflows POST their results here)
// ---------------------------------------------------------------------------

async function handleCallback(
  request: Request,
  env: Env,
  url: URL
): Promise<Response> {
  const authHeader = request.headers.get("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    return new Response("Unauthorized: missing Bearer token", { status: 401 });
  }

  const oidcToken = authHeader.slice(7);
  // Audience = this Worker's origin URL
  const audience = url.origin;

  const { valid, reason } = await verifyOIDCToken(
    oidcToken,
    env.ALLOWED_REPO_OWNER,
    env.ALLOWED_REPO_NAME,
    audience
  );

  if (!valid) {
    console.warn(
      JSON.stringify({ event: "oidc_verification_failed", reason })
    );
    return new Response(`Forbidden: ${reason}`, { status: 403 });
  }

  let body: CallbackPayload;
  try {
    body = (await request.json()) as CallbackPayload;
  } catch {
    return new Response("Bad Request: invalid JSON", { status: 400 });
  }

  const { component, category, subjob, status, sha } = body;
  if (!component || !category || !subjob || !status || !sha) {
    return new Response("Bad Request: missing fields", { status: 400 });
  }
  if (status !== "success" && status !== "failure") {
    return new Response("Bad Request: status must be success or failure", {
      status: 400,
    });
  }

  console.log(
    JSON.stringify({
      event: "callback_received",
      component,
      category,
      subjob,
      status,
      sha,
    })
  );

  // Get a fresh installation token for the DO to use when updating the check run
  let ghToken: string;
  try {
    ghToken = await getInstallationToken(env, env.GITHUB_INSTALLATION_ID);
  } catch (err) {
    return new Response(`Failed to get installation token: ${String(err)}`, {
      status: 500,
    });
  }

  const repoFullName = `${env.ALLOWED_REPO_OWNER}/${env.ALLOWED_REPO_NAME}`;
  const doKey = `${repoFullName}:${sha}:${category}`;
  const doId = env.CHECK_COORDINATOR.idFromName(doKey);
  const coordinator = env.CHECK_COORDINATOR.get(doId);

  const doResponse = await coordinator.fetch(
    new Request("http://do/result", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ component, subjob, status, token: ghToken }),
    })
  );

  // If the DO returned 404 the state isn't initialised yet — caller retries
  return new Response(await doResponse.text(), { status: doResponse.status });
}

// ---------------------------------------------------------------------------
// Webhook HMAC signature verification
// ---------------------------------------------------------------------------

async function verifyWebhookSignature(
  body: string,
  headers: Headers,
  secret: string
): Promise<boolean> {
  const signature = headers.get("X-Hub-Signature-256");
  if (!signature) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(body)
  );

  const expected =
    "sha256=" +
    Array.from(new Uint8Array(mac))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

  // Constant-time comparison
  if (signature.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < signature.length; i++) {
    diff |= signature.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}
