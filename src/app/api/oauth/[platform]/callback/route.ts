import { NextResponse, type NextRequest } from "next/server";

import { getCurrentUserId } from "@/lib/auth/current-user";
import { PLATFORMS } from "@/lib/connections/platforms";
import { upsertConnection } from "@/lib/connections/repo";
import { safeEquals } from "@/lib/crypto/secret-box";
import { STATE_COOKIE } from "@/lib/oauth/cookies";
import { exchangeCode } from "@/lib/oauth/flow";
import { DEFAULT_RETURN_PATH, resultUrl } from "@/lib/oauth/redirect";
import { getAdapter } from "@/lib/oauth/registry";
import { consumeState } from "@/lib/oauth/state-store";
import { OAuthProviderError } from "@/lib/oauth/types";

/**
 * STEP 2 of OAuth2: the provider sends the user back with a code.
 *
 * The order of checks below is deliberate - each one is cheaper than the one
 * after it, and each refuses to let a request reach the expensive, stateful
 * step unless it has already proven itself.
 *
 *   1. did the user decline?            (no work needed)
 *   2. is the state present in BOTH the URL and the cookie, and equal?
 *   3. can we atomically redeem that state exactly once?
 *   4. only now: spend a network call exchanging the code
 *   5. fetch identity - refuse to store a connection we cannot label
 *   6. encrypt and persist
 */
export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  ctx: RouteContext<"/api/oauth/[platform]/callback">
) {
  const { platform } = await ctx.params;
  const url = new URL(request.url);

  const adapter = getAdapter(platform);
  if (!adapter) {
    return NextResponse.json({ error: "Unknown platform" }, { status: 404 });
  }

  const fail = (code: string, returnPath = DEFAULT_RETURN_PATH) => {
    const response = NextResponse.redirect(
      new URL(resultUrl(returnPath, code, adapter.id), url.origin),
      302
    );
    response.cookies.delete(STATE_COOKIE);
    return response;
  };

  // 1. The user pressed Cancel on the provider's screen. Not an error.
  const providerError = url.searchParams.get("error");
  if (providerError) {
    // Log the detail; never reflect it into the URL we send the browser to.
    console.warn(
      `[oauth:${adapter.id}:callback] provider error`,
      providerError,
      url.searchParams.get("error_description")
    );
    const denied = ["access_denied", "user_denied", "user_cancelled_authorize"];
    if (denied.includes(providerError)) return fail("denied");

    // Distinguish the two provider rejections that are CONFIGURATION problems
    // from a generic failure. Both are fixed in the provider's dashboard, not
    // by retrying, and telling someone to "try again" sends them to audit the
    // wrong thing entirely - which is exactly what happened once already.
    const scopeRejected = [
      "unauthorized_scope_error",
      "invalid_scope",
      "invalid_request_scope",
    ];
    if (scopeRejected.includes(providerError)) return fail("scope_rejected");

    const redirectRejected = [
      "redirect_uri_mismatch",
      "invalid_redirect_uri",
      "invalid_request_redirect_uri",
    ];
    if (redirectRejected.includes(providerError)) return fail("redirect_mismatch");

    return fail("exchange_failed");
  }

  const code = url.searchParams.get("code");
  const stateParam = url.searchParams.get("state");
  const stateCookie = request.cookies.get(STATE_COOKIE)?.value;

  // 2. Both copies must exist and match. The cookie binds this callback to
  //    the browser that started the flow, so a leaked callback URL opened
  //    elsewhere fails here. Constant-time compare: a plain === leaks, via
  //    timing, how much of the prefix was right.
  if (!code || !stateParam || !stateCookie || !safeEquals(stateParam, stateCookie)) {
    return fail("state_invalid");
  }

  try {
    // 3. Redeem exactly once. Zero rows means never issued, already used, or
    //    expired - all the same answer to the caller.
    const saved = await consumeState(stateParam);
    if (!saved) return fail("state_invalid");

    // The state row records which platform and user it was issued for.
    // Without this, a state issued for one platform could be replayed at
    // another platform's callback.
    if (saved.platform !== adapter.id) return fail("state_invalid");

    const userId = getCurrentUserId();
    if (saved.user_id !== userId) return fail("state_invalid");

    const returnPath = saved.return_path || DEFAULT_RETURN_PATH;

    // 4. Exchange. redirect_uri must be the EXACT string used at authorize
    //    time, which is why it was stored rather than rebuilt.
    let tokens;
    try {
      tokens = await exchangeCode({
        adapter,
        code,
        redirectUri: saved.redirect_uri,
        codeVerifier: saved.code_verifier,
        requestedScopes: saved.requested_scopes,
      });
    } catch (error) {
      console.error(`[oauth:${adapter.id}:callback] exchange failed`, error);
      // A network failure is not the provider refusing us. Saying "the
      // platform refused" sends the user to check their app settings for a
      // problem that does not exist there.
      const networkFailure =
        error instanceof OAuthProviderError && error.code === "network_error";
      return fail(networkFailure ? "network_error" : "exchange_failed", returnPath);
    }

    // 5. Identity. A connection we cannot label is worse than none, so a
    //    failure here deliberately does NOT persist the tokens.
    let identity;
    try {
      identity = await adapter.fetchIdentity(tokens);
    } catch (error) {
      console.error(`[oauth:${adapter.id}:callback] identity failed`, error);
      const networkFailure =
        error instanceof OAuthProviderError && error.code === "network_error";
      return fail(networkFailure ? "network_error" : "identity_failed", returnPath);
    }

    // Did the provider actually grant everything we require? The user can
    // decline individual scopes, so trust the response, not the request.
    const required = PLATFORMS[adapter.id].scopes
      .filter((s) => s.required)
      .map((s) => s.scope);
    const granted = new Set(tokens.scopes);
    const missing = required.filter((s) => !granted.has(s));

    const status = missing.length > 0 ? "scope_insufficient" : "connected";
    const statusDetail =
      missing.length > 0
        ? `Some required permissions were not granted: ${missing.join(", ")}.`
        : null;

    // 6. Encrypt and persist.
    await upsertConnection({
      userId,
      platform: adapter.id,
      identity,
      tokens,
      status,
      statusDetail,
    });

    // Reconnecting but a different account was authorized: save it, and say
    // so, because the original connection still needs attention.
    const landedElsewhere =
      saved.mode === "reconnect" &&
      saved.reconnect_connection_id !== null &&
      status === "connected";

    const resultCode = landedElsewhere
      ? "ok"
      : missing.length > 0
        ? "partial_scopes"
        : "ok";

    const response = NextResponse.redirect(
      new URL(resultUrl(returnPath, resultCode, adapter.id), url.origin),
      302
    );
    response.cookies.delete(STATE_COOKIE);
    return response;
  } catch (error) {
    console.error(`[oauth:${adapter.id}:callback] unexpected`, error);
    return fail("exchange_failed");
  }
}
