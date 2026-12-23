import { NextRequest, NextResponse } from 'next/server';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { prisma } from '@/lib/prisma';
import { createActivityLog } from '@/lib/auth-utils';
import { encryptToken } from '@/lib/crypto';
import { hasWorkspacePermission } from '@/lib/rbac';
import {
  exchangeCodeForTokensAndProfile,
  getOAuthConfig,
  normalizePlatform,
} from '@/lib/social/oauth';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ platform: string }> }
) {
  const { platform: rawPlatform } = await params;
  const platform = normalizePlatform(rawPlatform);
  const { searchParams } = new URL(request.url);
  const state = searchParams.get('state');
  const code = searchParams.get('code');
  const oauthError = searchParams.get('error_description') || searchParams.get('error');

  if (!platform) {
    return NextResponse.json({ error: 'Unsupported OAuth platform' }, { status: 400 });
  }

  if (!state) {
    return NextResponse.json({ error: 'Missing OAuth state parameter' }, { status: 400 });
  }

  const storedState = await prisma.oAuthState.findUnique({ where: { state } });
  if (!storedState) {
    return NextResponse.json({ error: 'Invalid or already used OAuth state' }, { status: 400 });
  }

  // Single-use state token: delete immediately
  await prisma.oAuthState.delete({ where: { id: storedState.id } });

  const redirectBase = new URL(
    storedState.redirectPath || `/dashboard/${storedState.workspaceId}/settings?tab=accounts`,
    request.url
  );

  if (storedState.platform !== platform || storedState.expiresAt < new Date()) {
    redirectBase.searchParams.set('oauthError', 'OAuth state expired or platform mismatch. Please try again.');
    return NextResponse.redirect(redirectBase);
  }

  const session = await getServerSession(authOptions);
  if (!session?.user?.id || session.user.id !== storedState.userId) {
    redirectBase.searchParams.set('oauthError', 'Authenticated user mismatch during OAuth callback.');
    return NextResponse.redirect(redirectBase);
  }

  const permCheck = await hasWorkspacePermission(
    storedState.workspaceId,
    session.user.id,
    'manageSocialAccounts'
  );
  if (!permCheck.allowed) {
    redirectBase.searchParams.set('oauthError', 'You no longer have permission to connect accounts.');
    return NextResponse.redirect(redirectBase);
  }

  if (oauthError || !code) {
    redirectBase.searchParams.set('oauthError', oauthError || 'Authorization was cancelled or failed.');
    return NextResponse.redirect(redirectBase);
  }

  const config = getOAuthConfig(platform);
  if (!config) {
    redirectBase.searchParams.set('oauthError', `${platform} OAuth configuration missing on server.`);
    return NextResponse.redirect(redirectBase);
  }

  try {
    const profile = await exchangeCodeForTokensAndProfile(config, code, storedState.codeVerifier);
    const tokenExpiresAt = profile.expiresIn
      ? new Date(Date.now() + profile.expiresIn * 1000)
      : null;

    const account = await prisma.socialAccount.upsert({
      where: {
        workspaceId_platform_platformAccountId: {
          workspaceId: storedState.workspaceId,
          platform,
          platformAccountId: profile.platformAccountId,
        },
      },
      update: {
        accountName: profile.accountName,
        accountUsername: profile.accountUsername,
        accessToken: encryptToken(profile.accessToken),
        refreshToken: profile.refreshToken ? encryptToken(profile.refreshToken) : undefined,
        tokenExpiresAt,
        scope: profile.scope,
        status: 'CONNECTED',
      },
      create: {
        workspaceId: storedState.workspaceId,
        platform,
        platformAccountId: profile.platformAccountId,
        accountName: profile.accountName,
        accountUsername: profile.accountUsername,
        accessToken: encryptToken(profile.accessToken),
        refreshToken: profile.refreshToken ? encryptToken(profile.refreshToken) : null,
        tokenExpiresAt,
        scope: profile.scope,
        status: 'CONNECTED',
        ownerId: session.user.id,
      },
    });

    await prisma.accountPermission.upsert({
      where: {
        socialAccountId_userId: { socialAccountId: account.id, userId: session.user.id },
      },
      update: {
        canRead: true,
        canWrite: true,
        canPublish: true,
        canManage: true,
      },
      create: {
        socialAccountId: account.id,
        userId: session.user.id,
        canRead: true,
        canWrite: true,
        canPublish: true,
        canManage: true,
      },
    });

    await createActivityLog({
      workspaceId: storedState.workspaceId,
      userId: session.user.id,
      type: 'SOCIAL_ACCOUNT_CONNECTED',
      action: `Connected ${platform} account via OAuth: ${profile.accountName}`,
      resourceType: 'socialAccount',
      resourceId: account.id,
      metadata: { platform, accountName: profile.accountName, oauth: true },
    });

    redirectBase.searchParams.set('oauthSuccess', `${profile.accountName} (${platform}) connected successfully.`);
    return NextResponse.redirect(redirectBase);
  } catch (err) {
    console.error('OAuth callback error:', err);
    redirectBase.searchParams.set(
      'oauthError',
      err instanceof Error ? err.message : 'Failed to complete OAuth connection'
    );
    return NextResponse.redirect(redirectBase);
  }
}
