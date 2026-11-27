import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BadRequestException, ConflictException, ForbiddenException } from "@nestjs/common";
import { SitesService } from "./sites.service";

type Row = Record<string, any>;

function setup() {
  const tables: Record<string, Row[]> = {
    sites: [
      { id: "site-1", tenant_id: "t1", customer_id: "cust-1", site_name: "Sharma House", city: "Jaipur", status: "draft", verification_status: "pending", created_at: "2026-11-01" },
      { id: "site-2", tenant_id: "t1", customer_id: "cust-2", site_name: "Other House", city: "Jaipur", status: "draft", verification_status: "verified", created_at: "2026-11-02" }
    ],
    site_assignments: [],
    tenant_memberships: [{ tenant_id: "t1", user_id: "elec-1", is_active: true }, { tenant_id: "t1", user_id: "elec-2", is_active: true }],
    users: [
      { id: "cust-1", full_name: "Ravi Kumar", phone: "+919000000001", role: "customer", status: "active" },
      { id: "cust-2", full_name: "Asha", phone: null, role: "customer", status: "active" },
      { id: "elec-1", full_name: "Mohan Electric", phone: "+919000000009", role: "electrician", status: "active" },
      { id: "elec-2", full_name: "Suresh Wiring", phone: null, role: "electrician", status: "active" }
    ]
  };
  let nextId = 1;
  const notifications: Row[] = [];
  const table = (name: string) => {
    const filters: Array<(row: Row) => boolean> = [];
    let action: "select" | "insert" | "update" = "select";
    let payload: any = null;
    const run = () => {
      if (action === "insert") {
        const rows = (Array.isArray(payload) ? payload : [payload]).map((row: Row) => ({ id: `${name}-${nextId++}`, ...row }));
        tables[name].push(...rows);
        return rows;
      }
      const matched = tables[name].filter((row) => filters.every((filter) => filter(row)));
      if (action === "update") matched.forEach((row) => Object.assign(row, payload));
      return matched.map((row) => ({ ...row }));
    };
    const builder: any = {
      select: () => builder,
      insert: (value: unknown) => ((action = "insert"), (payload = value), builder),
      update: (value: Row) => ((action = "update"), (payload = value), builder),
      eq: (column: string, value: unknown) => (filters.push((row) => row[column] === value), builder),
      in: (column: string, values: unknown[]) => (filters.push((row) => values.includes(row[column])), builder),
      order: () => builder,
      limit: () => builder,
      maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
      then: (resolve: (value: unknown) => unknown) => Promise.resolve({ data: run(), error: null }).then(resolve)
    };
    return builder;
  };
  const service = new SitesService(
    { getClient: () => ({ from: table }) } as any,
    { assertTenantAccess: async () => undefined } as any,
    { createBulkNotifications: async (args: Row) => notifications.push(args) } as any
  );
  const actor = (id: string, role: string) => ({ authUserId: `auth-${id}`, appUserId: id, role, defaultTenantId: "t1" });
  return { service, tables, notifications, actor };
}

describe("Site verification and assignment", () => {
  it("only lets the shop verify, needs a reason to reject, and tells the customer", async () => {
    const { service, tables, notifications, actor } = setup();
    await assert.rejects(service.verify(actor("cust-1", "customer"), "site-1", { decision: "verified" }), ForbiddenException);
    await assert.rejects(service.verify(actor("admin-1", "admin"), "site-1", { decision: "rejected" }), BadRequestException);
    await service.verify(actor("admin-1", "admin"), "site-1", { decision: "verified" });
    assert.equal(tables.sites[0].verification_status, "verified");
    assert.deepEqual(notifications.at(-1)!.userIds, ["cust-1"]);
    assert.match(notifications.at(-1)!.title, /is verified/);
  });

  it("refuses to assign to an unverified site, then assigns, replaces and notifies", async () => {
    const { service, tables, notifications, actor } = setup();
    const admin = actor("admin-1", "admin");
    await assert.rejects(service.assign(admin, "site-1", { role: "electrician", user_id: "elec-1" }), ConflictException);
    await service.verify(admin, "site-1", { decision: "verified" });
    await assert.rejects(service.assign(admin, "site-1", { role: "architect", user_id: "elec-1" }), /not an active architect/);

    await service.assign(admin, "site-1", { role: "electrician", user_id: "elec-1" });
    assert.equal(tables.sites[0].status, "assigned");
    assert.ok(notifications.some((note) => note.userIds.includes("elec-1") && /New site assigned/.test(note.title)));
    assert.ok(notifications.some((note) => note.userIds.includes("cust-1") && /Mohan Electric is your electrician/.test(note.title)));

    await service.assign(admin, "site-1", { role: "electrician", user_id: "elec-2" });
    const active = tables.site_assignments.filter((row) => row.status === "active");
    assert.deepEqual(active.map((row) => row.user_id), ["elec-2"]);
  });

  it("shows customers only their own sites and only the professionals assigned to them", async () => {
    const { service, actor } = setup();
    const admin = actor("admin-1", "admin");
    await service.assign(admin, "site-2", { role: "electrician", user_id: "elec-1" });

    const mine = await service.list(actor("cust-1", "customer"));
    assert.equal(mine.sites.length, 1);
    assert.deepEqual(mine.sites[0].team, []);

    const theirs = await service.list(actor("cust-2", "customer"));
    assert.equal(theirs.sites[0].team[0].full_name, "Mohan Electric");

    const pro = await service.list(actor("elec-1", "electrician"));
    assert.deepEqual(pro.sites.map((site: any) => site.id), ["site-2"]);
    assert.equal((await service.list(actor("elec-2", "electrician"))).sites.length, 0);
  });
});
