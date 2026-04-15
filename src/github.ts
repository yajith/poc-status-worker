import type { Env } from "./index.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function base64urlEncode(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function objectToBase64url(obj: unknown): string {
  return base64urlEncode(new TextEncoder().encode(JSON.stringify(obj)) as Uint8Array);
}

/**
 * Decode a base64-encoded PEM private key to a DER ArrayBuffer.
 * The key is stored as base64(PEM) in the environment secret.
 */
function pemBase64ToDer(pemBase64: string): ArrayBuffer {
  // Decode the outer base64 to get the PEM string
  const pem = atob(pemBase64);
  // Strip PEM headers and decode inner base64
  const b64 = pem
    .replace(/-----BEGIN[^-]+-----/g, "")
    .replace(/-----END[^-]+-----/g, "")
    .replace(/\s/g, "");
  const binary = atob(b64);
  const buf = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    buf[i] = binary.charCodeAt(i);
  }
  return buf.buffer as ArrayBuffer;
}

function githubHeaders(token: string): Record<string, string> {
  return {
    Authorization: `token ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "github-status-check-app/1.0",
  };
}

// ---------------------------------------------------------------------------
// App JWT (RS256)
// ---------------------------------------------------------------------------

/**
 * Create a short-lived GitHub App JWT signed with the App's RSA private key.
 * Valid for 10 minutes; GitHub requires iat to be in the past (we use iat - 60s).
 */
export async function createAppJWT(
  appId: string,
  privateKeyPemBase64: string
): Promise<string> {
  const der = pemBase64ToDer(privateKeyPemBase64);

  const key = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const now = Math.floor(Date.now() / 1000);
  const header = objectToBase64url({ alg: "RS256", typ: "JWT" });
  const payload = objectToBase64url({
    iat: now - 60,
    exp: now + 600,
    iss: appId,
  });

  const signingInput = `${header}.${payload}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput)
  );

  return `${signingInput}.${base64urlEncode(signature)}`;
}

// ---------------------------------------------------------------------------
// Installation token
// ---------------------------------------------------------------------------

export async function getInstallationToken(
  env: Env,
  installationId: string
): Promise<string> {
  const jwt = await createAppJWT(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY);

  const response = await fetch(
    `https://api.github.com/app/installations/${installationId}/access_tokens`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "github-status-check-app/1.0",
      },
    }
  );

  if (!response.ok) {
    const text = await response.text();
    throw new Error(
      `Failed to get installation token: ${response.status} ${text}`
    );
  }

  const data = (await response.json()) as { token: string };
  return data.token;
}

// ---------------------------------------------------------------------------
// PR changed files
// ---------------------------------------------------------------------------

export async function getPRChangedFiles(
  token: string,
  repoFullName: string,
  prNumber: number
): Promise<string[]> {
  const files: string[] = [];
  let page = 1;

  while (true) {
    const response = await fetch(
      `https://api.github.com/repos/${repoFullName}/pulls/${prNumber}/files?per_page=100&page=${page}`,
      { headers: githubHeaders(token) }
    );

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Failed to fetch PR files: ${response.status} ${text}`);
    }

    const data = (await response.json()) as Array<{ filename: string }>;
    files.push(...data.map((f) => f.filename));

    if (data.length < 100) break;
    page++;
  }

  return files;
}

// ---------------------------------------------------------------------------
// Check Runs API
// ---------------------------------------------------------------------------

export async function createCheckRun(
  token: string,
  repoFullName: string,
  sha: string,
  name: string,
  status: "in_progress" | "completed",
  conclusion?: "success" | "failure" | "skipped",
  summary?: string
): Promise<number> {
  const body: Record<string, unknown> = {
    name,
    head_sha: sha,
    status,
    output: {
      title: summary ?? name,
      summary: summary ?? "",
    },
  };

  if (conclusion !== undefined) {
    body["conclusion"] = conclusion;
  }

  const response = await fetch(
    `https://api.github.com/repos/${repoFullName}/check-runs`,
    {
      method: "POST",
      headers: {
        ...githubHeaders(token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }
  );

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Failed to create check run: ${response.status} ${text}`);
  }

  const data = (await response.json()) as { id: number };
  return data.id;
}

export async function updateCheckRun(
  token: string,
  repoFullName: string,
  checkRunId: number,
  conclusion: "success" | "failure" | "skipped",
  summary: string
): Promise<void> {
  const response = await fetch(
    `https://api.github.com/repos/${repoFullName}/check-runs/${checkRunId}`,
    {
      method: "PATCH",
      headers: {
        ...githubHeaders(token),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        status: "completed",
        conclusion,
        output: {
          title: summary,
          summary,
        },
      }),
    }
  );

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Failed to update check run: ${response.status} ${text}`);
  }
}
