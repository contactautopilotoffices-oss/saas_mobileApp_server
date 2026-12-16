import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser, invalidateAllAccessForUser } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { revokeAppleWithAuthorizationCode, usesAppleSignIn } from "@/lib/appleSignIn";

/** Close only the verified caller's account. Keep its ID for historical workspace records. */
export async function POST(request: NextRequest) {
  const auth = await getAuthenticatedUser(request);
  if (auth.response || !auth.user) {
    return auth.response ?? NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body: { confirm?: unknown; appleAuthorizationCode?: unknown } = {};
  try {
    body = await request.json();
  } catch {
    // fall through to the confirm check
  }
  if (body?.confirm !== "DELETE") {
    return NextResponse.json({ error: 'Send { "confirm": "DELETE" } to delete this account.' }, { status: 400 });
  }

  const userId = auth.user.id;
  const admin = createAdminClient();
  const now = new Date().toISOString();

  // Sign in with Apple: revoke the Apple authorization first, before anything is changed, so a failure here
  // leaves the account untouched and the request can simply be retried.
  const { data: authUser, error: authUserError } = await admin.auth.admin.getUserById(userId);
  if (authUserError || !authUser?.user) {
    console.error("[delete-account] could not read sign-in identities:", authUserError?.message);
    return NextResponse.json({ error: "Your account could not be deleted. Please try again." }, { status: 500 });
  }
  if (usesAppleSignIn(authUser.user)) {
    const code = typeof body.appleAuthorizationCode === "string" ? body.appleAuthorizationCode.trim() : "";
    if (!code) {
      return NextResponse.json(
        { error: "Confirm with Apple to delete an account that uses Sign in with Apple.", code: "APPLE_REAUTH_REQUIRED" },
        { status: 400 }
      );
    }
    const appleIdentity = authUser.user.identities?.find((identity) => identity.provider === "apple");
    const subject = appleIdentity?.identity_data?.sub ?? appleIdentity?.id;
    if (typeof subject !== "string" || !subject) {
      return NextResponse.json({ error: "Could not verify the linked Apple account." }, { status: 409 });
    }
    const revoked = await revokeAppleWithAuthorizationCode(code, subject);
    if (!revoked.ok) {
      console.error("[delete-account] Apple revocation failed:", revoked.reason, revoked.detail ?? "");
      const status = revoked.reason === "code_rejected" ? 400 : 503;
      return NextResponse.json(
        {
          error:
            revoked.reason === "code_rejected"
              ? "Apple did not accept the confirmation. Please try again."
              : "We could not reach Apple to close your Sign in with Apple link. Please try again shortly.",
          code: revoked.reason === "code_rejected" ? "APPLE_REAUTH_REQUIRED" : "APPLE_REVOKE_UNAVAILABLE",
        },
        { status }
      );
    }
  }

  try {
    // 1. Memberships.
    const orgRes = await admin.from("organization_memberships").update({ is_active: false }).eq("user_id", userId);
    const propRes = await admin.from("property_memberships").update({ is_active: false }).eq("user_id", userId);
    if (orgRes.error || propRes.error) {
      throw new Error(orgRes.error?.message || propRes.error?.message || "Could not remove memberships");
    }

    // Complete these idempotent writes before retiring the identity so a failed request can be retried.
    const pushRes = await admin
      .from("push_tokens")
      .update({ is_active: false, updated_at: now })
      .eq("user_id", userId);
    if (pushRes.error) throw pushRes.error;

    const voiceRes = await admin.from("voice_profiles").delete().eq("user_id", userId);
    if (voiceRes.error) throw voiceRes.error;

    // 3. Employee profile link.
    const empRes = await admin
      .from("employee_profiles")
      .update({ user_id: null, reconciliation_status: "unlinked" })
      .eq("user_id", userId);
    if (empRes.error) throw empRes.error;

    // 4. Anonymise the profile row.
    const anonymised = {
      full_name: "Deleted user",
      email: `deleted+${userId}@deleted.invalid`,
      phone: null,
      user_photo_url: null,
      online_status: "offline",
      deleted_at: now,
      is_master_admin: false,
    };
    const userRes = await admin.from("users").update(anonymised).eq("id", userId);
    if (userRes.error) throw new Error(`Could not anonymise profile: ${userRes.error.message}`);

    // Supabase soft deletion retires the sign-in identity and preserves the account row.
    const { error: authDeleteError } = await admin.auth.admin.deleteUser(userId, true);
    if (authDeleteError) throw authDeleteError;

    const auditRes = await admin.from("user_management_audit_logs").insert({
      action: "delete_user",
      target_user_id: userId,
      admin_user_id: userId,
      details: { reason: "Deleted by the account holder in the mobile app" },
    });
    if (auditRes.error) console.error("[delete-account] audit log:", auditRes.error.message);

    await invalidateAllAccessForUser(userId);

    return NextResponse.json({ success: true });
  } catch (error: any) {
    console.error("[delete-account] failed for", userId, error);
    return NextResponse.json(
      { error: "Your account could not be fully deleted. Please try again or contact support." },
      { status: 500 }
    );
  }
}
