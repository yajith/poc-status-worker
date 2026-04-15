// ---------------------------------------------------------------------------
// GitHub Actions OIDC token verification
//
// GitHub Actions issues RS256-signed JWTs from:
//   https://token.actions.githubusercontent.com
//
// We verify against their public JWKS and check relevant claims.
// ---------------------------------------------------------------------------

interface JWK {
  kid: string;
  kty: string;
  alg: string;
  use: string;
  n: string;
  e: string;
}

interface JWKS {
  keys: JWK[];
}

// Module-level JWKS cache (persists for Worker instance lifetime)
let cachedJWKS: JWKS | null = null;
let jwksCacheTime = 0;
const JWKS_TTL_MS = 60 * 60 * 1000; // 1 hour
const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
const GITHUB_JWKS_URL = `${GITHUB_OIDC_ISSUER}/.well-known/jwks`;

async function getGitHubJWKS(): Promise<JWKS> {
  if (cachedJWKS !== null && Date.now() - jwksCacheTime < JWKS_TTL_MS) {
    return cachedJWKS;
  }

  const response = await fetch(GITHUB_JWKS_URL);
  if (!response.ok) {
    throw new Error(`Failed to fetch JWKS: ${response.status}`);
  }

  cachedJWKS = (await response.json()) as JWKS;
  jwksCacheTime = Date.now();
  return cachedJWKS;
}

function base64urlDecode(str: string): ArrayBuffer {
  // Convert base64url → base64 → binary
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  const binary = atob(padded);
  const buf = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    buf[i] = binary.charCodeAt(i);
  }
  return buf.buffer;
}

export interface OIDCVerifyResult {
  valid: boolean;
  reason?: string;
}

/**
 * Verify a GitHub Actions OIDC token.
 *
 * @param token          - The raw Bearer token from the Authorization header
 * @param expectedOwner  - Expected repository_owner claim (your GitHub username)
 * @param expectedRepo   - Expected repository claim (owner/repo-name)
 * @param expectedAudience - Expected aud claim (Worker URL)
 */
export async function verifyOIDCToken(
  token: string,
  expectedOwner: string,
  expectedRepo: string,
  expectedAudience: string
): Promise<OIDCVerifyResult> {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return { valid: false, reason: "malformed JWT: expected 3 parts" };
  }

  const [headerB64, payloadB64, signatureB64] = parts as [
    string,
    string,
    string,
  ];

  // Decode header
  let header: { alg?: string; kid?: string };
  try {
    header = JSON.parse(atob(headerB64.replace(/-/g, "+").replace(/_/g, "/")));
  } catch {
    return { valid: false, reason: "malformed JWT header" };
  }

  if (header.alg !== "RS256") {
    return { valid: false, reason: `unexpected algorithm: ${header.alg}` };
  }

  if (!header.kid) {
    return { valid: false, reason: "missing kid in header" };
  }

  // Fetch JWKS and find matching key
  let jwks: JWKS;
  try {
    jwks = await getGitHubJWKS();
  } catch (err) {
    return { valid: false, reason: `JWKS fetch failed: ${String(err)}` };
  }

  const jwk = jwks.keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    return { valid: false, reason: `no key found for kid: ${header.kid}` };
  }

  // Import the public key
  let publicKey: CryptoKey;
  try {
    publicKey = await crypto.subtle.importKey(
      "jwk",
      jwk as unknown as JsonWebKey,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );
  } catch (err) {
    return { valid: false, reason: `key import failed: ${String(err)}` };
  }

  // Verify signature
  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const signature = base64urlDecode(signatureB64);

  let signatureValid: boolean;
  try {
    signatureValid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      publicKey,
      signature,
      signingInput
    );
  } catch (err) {
    return { valid: false, reason: `signature verification error: ${String(err)}` };
  }

  if (!signatureValid) {
    return { valid: false, reason: "invalid signature" };
  }

  // Decode and validate claims
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(
      atob(payloadB64.replace(/-/g, "+").replace(/_/g, "/"))
    );
  } catch {
    return { valid: false, reason: "malformed JWT payload" };
  }

  const now = Math.floor(Date.now() / 1000);

  if (typeof claims["exp"] !== "number" || claims["exp"] < now) {
    return { valid: false, reason: "token expired" };
  }

  if (claims["iss"] !== GITHUB_OIDC_ISSUER) {
    return { valid: false, reason: `unexpected issuer: ${claims["iss"]}` };
  }

  // aud can be a string or array
  const aud = claims["aud"];
  const audList = Array.isArray(aud) ? aud : [aud];
  if (!audList.includes(expectedAudience)) {
    return {
      valid: false,
      reason: `unexpected audience: ${JSON.stringify(aud)}`,
    };
  }

  if (claims["repository_owner"] !== expectedOwner) {
    return {
      valid: false,
      reason: `unexpected repository_owner: ${claims["repository_owner"]}`,
    };
  }

  if (claims["repository"] !== `${expectedOwner}/${expectedRepo}`) {
    return {
      valid: false,
      reason: `unexpected repository: ${claims["repository"]}`,
    };
  }

  return { valid: true };
}
