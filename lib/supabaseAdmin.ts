import { createClient, type SupabaseClient } from '@supabase/supabase-js';

/**
 * Returns a Supabase admin client using SUPABASE_SERVICE_ROLE_KEY when configured.
 * Used for token-authenticated capture & background jobs that run without user cookies.
 */
export function createAdminClient(): SupabaseClient | null {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

  if (!supabaseUrl || !serviceRoleKey) {
    return null;
  }

  return createClient(supabaseUrl, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
}
