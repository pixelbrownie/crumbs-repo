import { NextResponse } from 'next/server';

export const dynamic = 'force-dynamic';

/**
 * Checks whether Supabase Auth is configured, reachable, and has Google OAuth enabled.
 */
export async function GET() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();

  if (
    !supabaseUrl ||
    !supabaseKey ||
    supabaseUrl.includes('placeholder') ||
    supabaseUrl.includes('your-project-id') ||
    supabaseUrl.includes('←')
  ) {
    return NextResponse.json(
      {
        ok: false,
        googleEnabled: false,
        error: 'Supabase credentials are missing or still set to placeholders in .env.local.',
      },
      { status: 503 }
    );
  }

  const baseUrl = supabaseUrl.replace(/\/+$/, '');

  try {
    const res = await fetch(`${baseUrl}/auth/v1/settings`, {
      headers: { apikey: supabaseKey },
      cache: 'no-store',
      signal: AbortSignal.timeout(4000),
    });

    if (res.status === 401 || res.status === 403) {
      return NextResponse.json(
        {
          ok: false,
          googleEnabled: false,
          error: 'Supabase rejected the configured anon key. Check NEXT_PUBLIC_SUPABASE_ANON_KEY in .env.local.',
        },
        { status: 502 }
      );
    }

    if (!res.ok) {
      return NextResponse.json(
        {
          ok: false,
          googleEnabled: false,
          error: `Supabase auth service returned HTTP ${res.status}. Verify your Supabase project is active.`,
        },
        { status: 502 }
      );
    }

    const settings = (await res.json()) as { external?: { google?: boolean } };
    if (settings?.external && settings.external.google === false) {
      return NextResponse.json(
        {
          ok: false,
          googleEnabled: false,
          error: 'Google sign-in is disabled in Supabase. Enable Google under Authentication → Providers.',
        },
        { status: 400 }
      );
    }

    return NextResponse.json({ ok: true, googleEnabled: true });
  } catch {
    return NextResponse.json(
      {
        ok: false,
        googleEnabled: false,
        error: `Cannot reach Supabase project (${baseUrl}). The project may be deleted, paused, or misconfigured in .env.local.`,
      },
      { status: 503 }
    );
  }
}
