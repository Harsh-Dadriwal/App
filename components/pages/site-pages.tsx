"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { FormNotice, QueryState, useMutationAction, useRows } from "@/components/data-view";
import { assignToSite, listManagedSites, listSiteProfessionals, removeFromSite, verifySite } from "@/lib/backend/modules/sites-gateway";
import {
  SITE_VERIFICATION_LABELS,
  siteAddress,
  type ManagedSite,
  type SiteList,
  type SiteProfessional,
  type SiteVerification,
  type TeamRole
} from "@mahalaxmi/core/gateway/sites-gateway";

function formatWhen(value: string) {
  return new Date(value).toLocaleDateString("en-IN", { dateStyle: "medium" });
}

function VerificationBadge({ status }: { status: SiteVerification }) {
  const tone = status === "verified" ? "delivered" : status === "rejected" ? "cancelled" : "submitted";
  return <span className={`order-status order-status--${tone}`}>{SITE_VERIFICATION_LABELS[status]}</span>;
}

function useSites() {
  return useRows<SiteList>(async () => {
    const result = await listManagedSites();
    return { data: result.data ? [result.data] : [], error: result.error };
  }, []);
}

/** Customers: only the electricians and architects the shop assigned to their own sites. */
export function CustomerTeamPage() {
  const sites = useSites();
  const list = sites.data[0]?.sites ?? [];
  const members = list.flatMap((site) => site.team.map((member) => ({ ...member, site })));

  return (
    <div className="page-stack">
      <div>
        <h2 className="shop-title">My team</h2>
        <p className="shop-muted">The electricians and architects working on your sites. The shop assigns them once it has verified your site.</p>
      </div>
      <QueryState
        loading={sites.loading}
        error={sites.error}
        hasData={members.length > 0}
        empty={{
          title: list.length ? "No one assigned yet" : "Add your site first",
          description: list.length
            ? "Once the shop verifies your site, it assigns an electrician or architect and they appear here."
            : "Add your home or project under Sites. After the shop verifies it, your electrician and architect appear here."
        }}
      >
        <div className="order-list">
          {members.map((member) => (
            <article key={member.assignment_id} className="order-card">
              <header>
                <div>
                  <strong>{member.full_name}</strong>
                  <span className="shop-muted"> · {member.role === "electrician" ? "Electrician" : "Architect"}</span>
                </div>
                <span className="order-role">{member.site.site_name}</span>
              </header>
              {member.city ? <p className="order-note">{member.city}</p> : null}
              {member.phone ? (
                <div className="order-actions">
                  <a className="primary-button" href={`tel:${member.phone}`}>Call {member.phone}</a>
                  <a className="secondary-button" href={`https://wa.me/${member.phone.replace(/\D/g, "")}`} target="_blank" rel="noreferrer">WhatsApp</a>
                </div>
              ) : null}
            </article>
          ))}
        </div>
      </QueryState>
      <p className="shop-muted">
        Manage your sites under <Link href="/customer/sites">Sites</Link>.
      </p>
    </div>
  );
}

const FILTERS: Array<{ id: SiteVerification; label: string }> = [
  { id: "pending", label: "To verify" },
  { id: "verified", label: "Verified" },
  { id: "rejected", label: "Not verified" }
];

function AssignRow({ site, role, people, onDone }: { site: ManagedSite; role: TeamRole; people: SiteProfessional[]; onDone: () => void }) {
  const action = useMutationAction();
  const current = site.team.find((member) => member.role === role);
  const [choice, setChoice] = useState("");
  const options = people.filter((person) => person.role === role);

  return (
    <div className="site-assign-row">
      <span className="site-assign-label">{role === "electrician" ? "Electrician" : "Architect"}</span>
      {current ? (
        <span className="site-assign-current">
          <strong>{current.full_name}</strong>
          {current.phone ? <> · {current.phone}</> : null}
          <button
            type="button"
            className="text-link-button"
            disabled={action.isSubmitting}
            onClick={() => window.confirm(`Remove ${current.full_name} from ${site.site_name}?`) && void action.run(() => removeFromSite(site.id, current.assignment_id), "Removed.").then(onDone)}
          >
            Remove
          </button>
        </span>
      ) : (
        <span className="shop-muted">Not assigned</span>
      )}
      <select value={choice} onChange={(event) => setChoice(event.target.value)} aria-label={`Choose ${role}`}>
        <option value="">{current ? `Change ${role}…` : `Choose ${role}…`}</option>
        {options.map((person) => (
          <option key={person.id} value={person.id} disabled={person.id === current?.user_id}>
            {person.full_name}
            {person.city ? ` · ${person.city}` : ""} · {person.active_sites} active site{person.active_sites === 1 ? "" : "s"}
            {person.verification_status !== "verified" ? " · not verified" : ""}
          </option>
        ))}
      </select>
      <button
        type="button"
        className="primary-button"
        disabled={!choice || action.isSubmitting}
        onClick={() =>
          void action.run(() => assignToSite(site.id, role, choice), "Assigned. Both the customer and the professional were notified.").then((ok) => {
            if (ok) {
              setChoice("");
              onDone();
            }
          })
        }
      >
        Assign
      </button>
      <FormNotice error={action.error} success={null} />
    </div>
  );
}

/** Admins: check that each site a customer adds is real, then assign its electrician and architect. */
export function AdminSitesPage() {
  const sites = useSites();
  const professionals = useRows<SiteProfessional>(async () => {
    const result = await listSiteProfessionals();
    return { data: result.data ?? [], error: result.error };
  }, []);
  const action = useMutationAction();
  const [filter, setFilter] = useState<SiteVerification>("pending");
  const [search, setSearch] = useState("");
  const all = sites.data[0]?.sites ?? [];
  const list = useMemo(() => {
    const q = search.trim().toLowerCase();
    return all
      .filter((site) => site.verification_status === filter)
      .filter((site) => !q || [site.site_name, site.site_code, site.city, site.customer?.full_name, site.customer?.phone].some((value) => String(value ?? "").toLowerCase().includes(q)));
  }, [all, filter, search]);
  const refresh = () => sites.refetch?.();

  return (
    <div className="page-stack">
      <div>
        <h2 className="shop-title">Sites</h2>
        <p className="shop-muted">Check every site a customer adds is real (call them or visit), then verify it. Only verified sites can be given an electrician or architect, or appear for bidding.</p>
      </div>
      <div className="pl-segment" role="radiogroup" aria-label="Verification">
        {FILTERS.map((option) => {
          const count = all.filter((site) => site.verification_status === option.id).length;
          return (
            <button key={option.id} type="button" role="radio" aria-checked={filter === option.id} className={filter === option.id ? "is-active" : ""} onClick={() => setFilter(option.id)}>
              {option.label}
              {count ? ` (${count})` : ""}
            </button>
          );
        })}
      </div>
      <input className="site-search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search site, city, customer or phone" aria-label="Search sites" />
      <FormNotice error={action.error} success={action.success} />
      <QueryState
        loading={sites.loading}
        error={sites.error}
        hasData={list.length > 0}
        empty={{ title: "Nothing here", description: filter === "pending" ? "New sites customers add appear here for checking." : "No sites with this status." }}
      >
        <div className="order-list">
          {list.map((site) => (
            <article key={site.id} className="order-card">
              <header>
                <div>
                  <strong>{site.site_name}</strong>
                  <span className="shop-muted">
                    {site.site_code ? ` · ${site.site_code}` : ""} · added {formatWhen(site.created_at)}
                  </span>
                </div>
                <VerificationBadge status={site.verification_status} />
              </header>
              <div className="order-customer">
                <span>
                  Customer: <strong>{site.customer?.full_name ?? "—"}</strong>
                  {site.customer?.phone ? <> · <a href={`tel:${site.customer.phone}`}>{site.customer.phone}</a></> : null}
                </span>
                <span>{siteAddress(site) || "No address given"}</span>
                <span className="shop-muted">
                  {[site.project_type, site.area_sqft ? `${Number(site.area_sqft).toLocaleString("en-IN")} sq ft` : null].filter(Boolean).join(" · ")}
                </span>
                {site.description ? <span className="order-note">{site.description}</span> : null}
                {site.verification_note ? <span className="order-note">Note: {site.verification_note}</span> : null}
              </div>

              {site.verification_status === "verified" ? (
                <div className="site-assign">
                  <AssignRow site={site} role="electrician" people={professionals.data} onDone={refresh} />
                  <AssignRow site={site} role="architect" people={professionals.data} onDone={refresh} />
                </div>
              ) : null}

              <div className="order-actions">
                {site.verification_status !== "verified" ? (
                  <button
                    type="button"
                    className="primary-button"
                    disabled={action.isSubmitting}
                    onClick={() => void action.run(() => verifySite(site.id, "verified"), `${site.site_name} verified.`).then(refresh)}
                  >
                    Verify — site is real
                  </button>
                ) : null}
                {site.verification_status !== "rejected" ? (
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={action.isSubmitting}
                    onClick={() => {
                      const reason = window.prompt(`Why can't ${site.site_name} be verified? The customer will see this.`);
                      if (reason?.trim()) void action.run(() => verifySite(site.id, "rejected", reason.trim()), `${site.site_name} marked not verified.`).then(refresh);
                    }}
                  >
                    {site.verification_status === "verified" ? "Un-verify" : "Reject"}
                  </button>
                ) : null}
              </div>
            </article>
          ))}
        </div>
      </QueryState>
    </div>
  );
}
