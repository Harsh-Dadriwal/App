import {
  createNativeReadSupabaseClient,
  createNativeSupabaseClient,
  isSupabaseConfigured
} from "@mahalaxmi/core/supabase/client";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { supabaseSecureStorage } from "./secure-storage";

export { isSupabaseConfigured };

// Auth sessions (access/refresh tokens) live in the platform keystore via
// expo-secure-store, not in unencrypted AsyncStorage. Existing users will
// need to sign in once after updating, because their old AsyncStorage
// session is deliberately not migrated; it is purged below so no plaintext
// tokens remain on the device. AsyncStorage is still used for non-sensitive
// caches (catalogue, cart, profile snapshot).
void (async () => {
  try {
    const keys = await AsyncStorage.getAllKeys();
    const legacyAuthKeys = keys.filter(
      (key) => key.startsWith("sb-") && key.includes("-auth-token")
    );
    if (legacyAuthKeys.length) await AsyncStorage.multiRemove(legacyAuthKeys);
  } catch {
    // Best effort: a failed purge retries on the next launch.
  }
})();

export const supabase = createNativeSupabaseClient(supabaseSecureStorage);
export const supabaseRead = createNativeReadSupabaseClient(supabaseSecureStorage) ?? supabase;
