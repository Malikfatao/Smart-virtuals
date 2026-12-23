
const SUPABASE_URL = "https://boavjhqjrmiiwfpgvgkr.supabase.co";

const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_79aG3a_HfT4O3Ixjx0A5pw_ILoKAJCu";

const supabaseClient = window.supabase.createClient(
  SUPABASE_URL,
  SUPABASE_PUBLISHABLE_KEY
);

window.supabaseClient = supabaseClient;

console.log("Smart Virtuals Supabase connected successfully.");
