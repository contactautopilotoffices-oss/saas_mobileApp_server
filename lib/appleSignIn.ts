/**
 * Sign in with Apple: token revocation when an account is deleted.
 *
 * Apple's account-deletion guidance asks apps that offer Sign in with Apple to revoke the user's Apple tokens
 * through the Sign in with Apple REST API when the account is deleted. Supabase does not do this for us.
 *
 * Flow (no Apple tokens are stored): when an Apple user deletes their account, the app shows Apple's sheet once
 * more and sends the fresh one-time authorization code. Here we exchange that code for a refresh token and revoke
 * it, which ends the app's authorization for that Apple ID.
 *
 * Server settings (Vercel, never in code):
 *   APPLE_TEAM_ID       10-character Team ID of the paid Apple Developer team
 *   APPLE_KEY_ID        Key ID of the Sign in with Apple key (.p8)
 *   APPLE_PRIVATE_KEY   contents of the .p8 file (PEM; "\n" escapes are accepted)
 *   APPLE_CLIENT_ID     optional, defaults to the iOS bundle ID com.autopilotoffices.fms.ios
 *
 * Never logs codes, tokens or the key.
 */
import { createPrivateKey, sign } from "crypto";

const APPLE_AUDIENCE = "https://appleid.apple.com";
const TOKEN_URL = "https://appleid.apple.com/auth/token";
const REVOKE_URL = "https://appleid.apple.com/auth/revoke";
const DEFAULT_CLIENT_ID = "com.autopilotoffices.fms.ios";
const TIMEOUT_MS = 10_000;

interface AppleConfig {
  teamId: string;
  keyId: string;
  privateKey: string;
  clientId: string;
}

export type AppleRevokeResult =
  | { ok: true }
  | { ok: false; reason: "not_configured" | "code_rejected" | "revoke_failed" | "network"; detail?: string };

function appleConfig(env: Record<string, string | undefined> = process.env): AppleConfig | null {
  const teamId = String(env.APPLE_TEAM_ID ?? "").trim();
  const keyId = String(env.APPLE_KEY_ID ?? "").trim();
  const privateKey = String(env.APPLE_PRIVATE_KEY ?? "").replace(/\\n/g, "\n").trim();
  const clientId = String(env.APPLE_CLIENT_ID ?? DEFAULT_CLIENT_ID).trim();
  if (!teamId || !keyId || !privateKey || !clientId) return null;
  return { teamId, keyId, privateKey, clientId };
}

export function appleRevocationConfigured(): boolean {
  return appleConfig() !== null;
}

const b64url = (input: Buffer | string) =>
  Buffer.from(input).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/** Short-lived ES256 client secret, as Apple's REST API requires. */
function clientSecret(c: AppleConfig): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "ES256", kid: c.keyId }));
  const payload = b64url(JSON.stringify({ iss: c.teamId, iat: now, exp: now + 300, aud: APPLE_AUDIENCE, sub: c.clientId }));
  const signature = sign("sha256", Buffer.from(`${header}.${payload}`), {
    key: createPrivateKey(c.privateKey),
    dsaEncoding: "ieee-p1363",
  });
  return `${header}.${payload}.${b64url(signature)}`;
}

async function postForm(url: string, form: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

/** Exchanges the app's one-time authorization code and revokes the resulting token. */
export async function revokeAppleWithAuthorizationCode(authorizationCode: string, expectedSubject: string): Promise<AppleRevokeResult> {
  const c = appleConfig();
  if (!c) return { ok: false, reason: "not_configured" };

  try {
    const secret = clientSecret(c);
    const tokenRes = await postForm(TOKEN_URL, {
      client_id: c.clientId,
      client_secret: secret,
      code: authorizationCode,
      grant_type: "authorization_code",
    });
    if (!tokenRes.ok) {
      const body = (await tokenRes.json().catch(() => ({}))) as { error?: string };
      return { ok: false, reason: "code_rejected", detail: `HTTP ${tokenRes.status} ${body.error ?? ""}`.trim() };
    }
    const tokens = (await tokenRes.json()) as { id_token?: string; refresh_token?: string; access_token?: string };
    // This response comes directly from Apple's token endpoint over TLS.
    const payload = tokens.id_token?.split(".")[1];
    if (!payload) return { ok: false, reason: "code_rejected" };
    const identity = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (identity.iss !== APPLE_AUDIENCE || identity.aud !== c.clientId || identity.sub !== expectedSubject) {
      return { ok: false, reason: "code_rejected" };
    }
    const token = tokens.refresh_token ?? tokens.access_token;
    const hint = tokens.refresh_token ? "refresh_token" : "access_token";
    if (!token) return { ok: false, reason: "code_rejected", detail: "no token returned" };

    const revokeRes = await postForm(REVOKE_URL, {
      client_id: c.clientId,
      client_secret: secret,
      token,
      token_type_hint: hint,
    });
    if (!revokeRes.ok) return { ok: false, reason: "revoke_failed", detail: `HTTP ${revokeRes.status}` };
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: "network", detail: err instanceof Error ? err.name : "unknown" };
  }
}

/** True when the Supabase user signed in with Apple at least once. */
export function usesAppleSignIn(user: {
  identities?: Array<{ provider?: string }> | null;
  app_metadata?: { provider?: string; providers?: string[] } | null;
}): boolean {
  if (user.identities?.some((i) => i.provider === "apple")) return true;
  const meta = user.app_metadata ?? {};
  return meta.provider === "apple" || (Array.isArray(meta.providers) && meta.providers.includes("apple"));
}
