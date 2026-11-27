import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, UnauthorizedException } from "@nestjs/common";
import type { RequestActor } from "../../common/auth/auth.types";
import { SupabaseAdminService } from "../../common/supabase/supabase-admin.service";
import { TenantAccessService } from "../../common/tenancy/tenant-access.service";
import { NotificationsService } from "../notifications/notifications.service";

export type SiteVerification = "pending" | "verified" | "rejected";
type TeamRole = "electrician" | "architect";

const SITE_COLUMNS =
  "id, tenant_id, customer_id, site_code, site_name, project_type, site_address_line1, site_address_line2, city, state, postal_code, area_sqft, description, status, verification_status, verified_at, verification_note, created_at";
const isAdminRole = (role: string) => role === "admin" || role === "tenant_admin";

function cleanText(value: unknown, maxLength: number) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

/**
 * Sites customers add are checked by the shop before any electrician or architect works on
 * them. Customers only ever see the professionals assigned to their own sites.
 */
@Injectable()
export class SitesService {
  private readonly logger = new Logger(SitesService.name);

  constructor(
    private readonly supabaseAdmin: SupabaseAdminService,
    private readonly tenantAccess: TenantAccessService,
    private readonly notificationsService: NotificationsService
  ) {}

  private get db() {
    return this.supabaseAdmin.getClient();
  }

  private async requireContext(actor: RequestActor) {
    if (!actor.appUserId) throw new UnauthorizedException("Your profile could not be found. Please sign in again.");
    const tenantId = actor.defaultTenantId;
    if (!tenantId) throw new BadRequestException("Please select a workspace.");
    await this.tenantAccess.assertTenantAccess(actor, tenantId);
    const role = (actor.role ?? "").toLowerCase();
    return { userId: actor.appUserId, tenantId, role, isAdmin: isAdminRole(role) };
  }

  private requireAdmin(isAdmin: boolean) {
    if (!isAdmin) throw new ForbiddenException("Only the shop can verify sites and assign electricians or architects.");
  }

  private async notify(tenantId: string, userIds: string[], title: string, body: string, data: Record<string, unknown>) {
    try {
      await this.notificationsService.createBulkNotifications({ tenantId, userIds, title, body, data: { module: "sites", ...data } });
    } catch (error) {
      this.logger.warn(`Site notification failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async getSite(tenantId: string, siteId: string) {
    const result = await this.db.from("sites").select(SITE_COLUMNS).eq("id", siteId).eq("tenant_id", tenantId).maybeSingle();
    if (result.error) throw new Error(result.error.message);
    if (!result.data) throw new NotFoundException("This site could not be found.");
    return result.data as Record<string, any>;
  }

  /** Admins: every site. Customers: their own. Electricians/architects: sites they are assigned to. */
  async list(actor: RequestActor) {
    const { userId, tenantId, role, isAdmin } = await this.requireContext(actor);

    let siteIds: string[] | null = null;
    if (role === "electrician" || role === "architect") {
      const mine = await this.db.from("site_assignments").select("site_id").eq("user_id", userId).eq("status", "active");
      if (mine.error) throw new Error(mine.error.message);
      siteIds = (mine.data ?? []).map((row: any) => row.site_id as string);
      if (!siteIds.length) return { role: "professional", sites: [] };
    }

    let query = this.db.from("sites").select(SITE_COLUMNS).eq("tenant_id", tenantId).order("created_at", { ascending: false }).limit(300);
    if (siteIds) query = query.in("id", siteIds);
    else if (!isAdmin) query = query.eq("customer_id", userId);
    const sites = await query;
    if (sites.error) throw new Error(sites.error.message);
    const rows = (sites.data ?? []) as Array<Record<string, any>>;

    const assignments = rows.length
      ? await this.db.from("site_assignments").select("id, site_id, user_id, role, status, assigned_at").in("site_id", rows.map((row) => row.id)).eq("status", "active")
      : { data: [], error: null };
    if (assignments.error) throw new Error(assignments.error.message);
    const people = await this.db
      .from("users")
      .select("id, full_name, phone, email, city, role")
      .in("id", [...new Set([...rows.map((row) => row.customer_id), ...(assignments.data ?? []).map((row: any) => row.user_id)])].filter(Boolean));
    if (people.error) throw new Error(people.error.message);
    const byId = new Map((people.data ?? []).map((person: any) => [person.id, person]));

    return {
      role: isAdmin ? "admin" : siteIds ? "professional" : "customer",
      sites: rows.map((row) => {
        const customer = byId.get(row.customer_id);
        return {
          ...row,
          customer: customer ? { id: customer.id, full_name: customer.full_name, phone: customer.phone, email: isAdmin ? customer.email : undefined } : null,
          team: (assignments.data ?? [])
            .filter((assignment: any) => assignment.site_id === row.id)
            .map((assignment: any) => {
              const person = byId.get(assignment.user_id);
              return { assignment_id: assignment.id, role: assignment.role as TeamRole, user_id: assignment.user_id, full_name: person?.full_name ?? "—", phone: person?.phone ?? null, city: person?.city ?? null, assigned_at: assignment.assigned_at };
            })
        };
      })
    };
  }

  /** Admins: verified, active electricians and architects to choose from, with their current load. */
  async listProfessionals(actor: RequestActor) {
    const { tenantId, isAdmin } = await this.requireContext(actor);
    this.requireAdmin(isAdmin);
    const members = await this.db.from("tenant_memberships").select("user_id").eq("tenant_id", tenantId).eq("is_active", true);
    if (members.error) throw new Error(members.error.message);
    const ids = (members.data ?? []).map((row: any) => row.user_id as string);
    if (!ids.length) return [];
    const people = await this.db
      .from("users")
      .select("id, full_name, phone, city, role, verification_status")
      .in("id", ids)
      .in("role", ["electrician", "architect"])
      .eq("status", "active")
      .order("full_name");
    if (people.error) throw new Error(people.error.message);
    const load = await this.db.from("site_assignments").select("user_id").eq("status", "active").in("user_id", (people.data ?? []).map((p: any) => p.id));
    const counts = new Map<string, number>();
    for (const row of load.data ?? []) counts.set(row.user_id as string, (counts.get(row.user_id as string) ?? 0) + 1);
    return (people.data ?? []).map((person: any) => ({ ...person, active_sites: counts.get(person.id) ?? 0 }));
  }

  async verify(actor: RequestActor, siteId: string, body: Record<string, unknown>) {
    const { userId, tenantId, isAdmin } = await this.requireContext(actor);
    this.requireAdmin(isAdmin);
    const decision = body.decision === "verified" ? "verified" : body.decision === "rejected" ? "rejected" : null;
    if (!decision) throw new BadRequestException("Choose verify or reject.");
    const note = cleanText(body.note, 500) || null;
    if (decision === "rejected" && !note) throw new BadRequestException("Tell the customer why the site could not be verified.");
    const site = await this.getSite(tenantId, siteId);

    const updated = await this.db
      .from("sites")
      .update({ verification_status: decision, verified_at: new Date().toISOString(), verified_by: userId, verification_note: note, updated_at: new Date().toISOString() })
      .eq("id", siteId);
    if (updated.error) throw new Error(updated.error.message);

    if (decision === "rejected") {
      // A site that is not real must not keep anyone working on it.
      await this.db.from("site_assignments").update({ status: "removed", removed_at: new Date().toISOString() }).eq("site_id", siteId).eq("status", "active");
    }

    await this.notify(
      tenantId,
      [site.customer_id],
      decision === "verified" ? `Your site "${site.site_name}" is verified` : `Your site "${site.site_name}" could not be verified`,
      decision === "verified" ? "The shop can now assign an electrician or architect to it." : `Reason: ${note}. Edit the site details and it will be checked again.`,
      { siteId, verification: decision }
    );
    return { id: siteId, verification_status: decision };
  }

  /** Puts an electrician or architect on a verified site, replacing anyone in that role. */
  async assign(actor: RequestActor, siteId: string, body: Record<string, unknown>) {
    const { tenantId, isAdmin } = await this.requireContext(actor);
    this.requireAdmin(isAdmin);
    const role = body.role === "electrician" || body.role === "architect" ? (body.role as TeamRole) : null;
    const professionalId = cleanText(body.user_id, 64);
    if (!role || !professionalId) throw new BadRequestException("Choose an electrician or architect.");

    const site = await this.getSite(tenantId, siteId);
    if (site.verification_status !== "verified") throw new ConflictException("Verify this site before assigning anyone to it.");

    const person = await this.db.from("users").select("id, full_name, role, status").eq("id", professionalId).maybeSingle();
    if (person.error) throw new Error(person.error.message);
    if (!person.data || person.data.role !== role || person.data.status !== "active") {
      throw new BadRequestException(`That person is not an active ${role}.`);
    }

    const now = new Date().toISOString();
    // One electrician and one architect per site: the previous one steps off.
    const previous = await this.db.from("site_assignments").select("id, user_id").eq("site_id", siteId).eq("role", role).eq("status", "active");
    const replaced = (previous.data ?? []).filter((row: any) => row.user_id !== professionalId);
    if (replaced.length) {
      await this.db.from("site_assignments").update({ status: "removed", removed_at: now }).in("id", replaced.map((row: any) => row.id));
    }

    const existing = await this.db.from("site_assignments").select("id").eq("site_id", siteId).eq("user_id", professionalId).eq("role", role).maybeSingle();
    const saved = existing.data
      ? await this.db.from("site_assignments").update({ status: "active", assigned_at: now, removed_at: null }).eq("id", existing.data.id)
      : await this.db.from("site_assignments").insert({ tenant_id: tenantId, site_id: siteId, user_id: professionalId, role, status: "active", assigned_at: now });
    if (saved.error) throw new Error(saved.error.message);

    if (site.status === "draft" || site.status === "open_for_bidding") {
      await this.db.from("sites").update({ status: "assigned", updated_at: now }).eq("id", siteId);
    }

    const customer = await this.db.from("users").select("full_name, phone").eq("id", site.customer_id).maybeSingle();
    const place = [site.site_name, site.city].filter(Boolean).join(", ");
    await this.notify(tenantId, [professionalId], `New site assigned: ${site.site_name}`, `${place} for ${customer.data?.full_name ?? "a customer"}${customer.data?.phone ? ` (${customer.data.phone})` : ""}. Open Ongoing Projects.`, { siteId });
    await this.notify(tenantId, [site.customer_id], `${person.data.full_name} is your ${role}`, `Assigned to "${site.site_name}". You can contact them from My Team.`, { siteId });
    if (replaced.length) {
      await this.notify(tenantId, replaced.map((row: any) => row.user_id), `Removed from ${site.site_name}`, `The shop assigned another ${role} to this site.`, { siteId });
    }
    return { site_id: siteId, user_id: professionalId, role };
  }

  async unassign(actor: RequestActor, siteId: string, body: Record<string, unknown>) {
    const { tenantId, isAdmin } = await this.requireContext(actor);
    this.requireAdmin(isAdmin);
    const assignmentId = cleanText(body.assignment_id, 64);
    const site = await this.getSite(tenantId, siteId);
    const row = await this.db.from("site_assignments").select("id, user_id").eq("id", assignmentId).eq("site_id", siteId).eq("status", "active").maybeSingle();
    if (!row.data) throw new NotFoundException("That assignment could not be found.");
    const updated = await this.db.from("site_assignments").update({ status: "removed", removed_at: new Date().toISOString() }).eq("id", assignmentId);
    if (updated.error) throw new Error(updated.error.message);
    await this.notify(tenantId, [row.data.user_id as string], `Removed from ${site.site_name}`, "The shop removed you from this site.", { siteId });
    return { removed: true };
  }
}
