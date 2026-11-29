// Session cache ownership: login/signup call beginSession() so every query refetches
// under the new httpOnly cookie; sign-out MUST go through endSession() so the previous
// account's cached data never leaks into the next login on this browser.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiGet, apiPost } from "./api";
import type { User } from "./types";

const PRIVATE_QUERY_ROOTS = new Set([
  "me",
  "bookings",
  "booking",
  "wishlist",
  "notifications",
  "pending-feedback",
  "demo-cards",
  "admin-stats",
  "admin-concerts",
  "admin-bookings",
  "admin-customers",
]);

export function useMe() {
  return useQuery({
    queryKey: ["me"],
    queryFn: () => apiGet<User | null>("/auth/me"),
    staleTime: 30_000,
    retry: false,
  });
}

export function useSession() {
  const qc = useQueryClient();
  return {
    beginSession: async (user: User) => {
      // Do not await a reset of every active query here. In Firebase mode some
      // Firestore reads are long-lived, which left a successful sign-in or
      // registration button in its loading state indefinitely. The auth
      // endpoint has already returned the authoritative user, so publish it
      // immediately; route-specific queries will fetch when their screens mount.
      await qc.cancelQueries({ queryKey: ["me"] });
      qc.setQueryData(["me"], user);
    },
    endSession: async () => {
      await apiPost("/auth/logout");
      await qc.cancelQueries();
      // Publish the signed-out state before removing private queries so mounted
      // screens immediately stop rendering the previous account's data.
      qc.setQueryData(["me"], null);
      qc.setQueryData(["bookings", "mine"], []);
      qc.setQueryData(["wishlist"], []);
      qc.setQueryData(["notifications"], []);
      qc.removeQueries({
        predicate: (query) => PRIVATE_QUERY_ROOTS.has(String(query.queryKey[0] ?? "")),
      });
      qc.setQueryData(["me"], null);
    },
  };
}
