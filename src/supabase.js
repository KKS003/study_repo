import { createClient } from '@supabase/supabase-js';

const url = import.meta.env.VITE_SUPABASE_URL;
const key = import.meta.env.VITE_SUPABASE_ANON_KEY;

export const db = url && key ? createClient(url, key) : null;

export function unwrap({ data, error }) {
  if (error) throw error;
  return data;
}

export async function signIn() {
  const { session } = unwrap(await db.auth.getSession());
  if (!session) unwrap(await db.auth.signInAnonymously());
}

export async function syncClock() {
  const sent = Date.now();
  const stamp = unwrap(await db.rpc('get_server_time'));
  const offset = Date.parse(stamp) - (sent + Date.now()) / 2;
  return () => Date.now() + offset;
}

export async function fetchRoom(code) {
  return unwrap(await db.from('rooms').select('*').eq('code', code).maybeSingle());
}
