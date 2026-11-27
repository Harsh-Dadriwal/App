import type { BackendRequestOptions } from "./http";
import type { BackendResult } from "../types/contracts";

export type SiteVerification = "pending" | "verified" | "rejected";
export type TeamRole = "electrician" | "architect";

export type SiteTeamMember = {
  assignment_id: string;
  role: TeamRole;
  user_id: string;
  full_name: string;
  phone: string | null;
  city: string | null;
  assigned_at: string;
};

export type ManagedSite = {
  id: string;
  site_code: string | null;
  site_name: string;
  project_type: string | null;
  site_address_line1: string | null;
  site_address_line2: string | null;
  city: string | null;
  state: string | null;
  postal_code: string | null;
  area_sqft: number | null;
  description: string | null;
  status: string;
  verification_status: SiteVerification;
  verified_at: string | null;
  verification_note: string | null;
  created_at: string;
  customer: { id: string; full_name: string; phone: string | null; email?: string | null } | null;
  team: SiteTeamMember[];
};

export type SiteList = { role: "admin" | "customer" | "professional"; sites: ManagedSite[] };

export type SiteProfessional = { id: string; full_name: string; phone: string | null; city: string | null; role: TeamRole; verification_status: string; active_sites: number };

export const SITE_VERIFICATION_LABELS: Record<SiteVerification, string> = {
  pending: "Waiting for verification",
  verified: "Verified",
  rejected: "Not verified"
};

export function siteAddress(site: Pick<ManagedSite, "site_address_line1" | "site_address_line2" | "city" | "state" | "postal_code">) {
  return [site.site_address_line1, site.site_address_line2, site.city, site.state, site.postal_code].filter(Boolean).join(", ");
}

type Dependencies = { backendRequest: <T>(path: string, options?: BackendRequestOptions) => Promise<BackendResult<T>> };

export function createSitesGateway({ backendRequest }: Dependencies) {
  return {
    listManagedSites: () => backendRequest<SiteList>("/api/v1/sites", { timeoutMs: 20_000 }),
    listSiteProfessionals: () => backendRequest<SiteProfessional[]>("/api/v1/sites/professionals", { timeoutMs: 20_000 }),
    verifySite: (siteId: string, decision: "verified" | "rejected", note?: string) =>
      backendRequest<{ id: string; verification_status: SiteVerification }>(`/api/v1/sites/${siteId}/verify`, { method: "POST", body: { decision, note }, timeoutMs: 15_000 }),
    assignToSite: (siteId: string, role: TeamRole, userId: string) =>
      backendRequest<{ site_id: string }>(`/api/v1/sites/${siteId}/assign`, { method: "POST", body: { role, user_id: userId }, timeoutMs: 15_000 }),
    removeFromSite: (siteId: string, assignmentId: string) =>
      backendRequest<{ removed: boolean }>(`/api/v1/sites/${siteId}/unassign`, { method: "POST", body: { assignment_id: assignmentId }, timeoutMs: 15_000 })
  };
}
