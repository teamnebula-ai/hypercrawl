/** Return whether a Postgres connection targets Supabase-managed infrastructure. */
export function isSupabaseConnectionString(connectionString: string): boolean {
  try {
    const url = new URL(connectionString);
    const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
    return (
      (url.protocol === "postgres:" || url.protocol === "postgresql:") &&
      (hostname === "supabase.com" || hostname.endsWith(".supabase.com"))
    );
  } catch {
    return false;
  }
}
