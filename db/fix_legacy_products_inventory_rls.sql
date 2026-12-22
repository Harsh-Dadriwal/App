-- Fix legacy RLS: products / product_inventory / payment_records
-- Additive SQL migration. Safe to run more than once (idempotent).
--
-- Why: the legacy catalogue tables shipped with permissive policies
-- (see db/full_project_rebuild_complete.sql):
--   products_read                 FOR SELECT TO authenticated USING (true)
--   product_inventory_read        FOR SELECT TO authenticated USING (true)
--   product_inventory_supplier_update
--                                 FOR UPDATE TO authenticated
--                                 USING (current_profile_role() = 'supplier')
-- so ANY signed-in user could read every tenant's products (incl. base_price)
-- and stock, and ANY supplier could change ANY tenant's stock quantities.
-- payment_records was created without ENABLE ROW LEVEL SECURITY at all, so
-- with Supabase's default table grants any signed-in (or anon) client could
-- read/write Razorpay payment rows directly.
--
-- What the code actually needs (checked across web app/, components/, lib/,
-- Nest API apps/api/, and mobile/src/):
--   * products / product_inventory are still used directly from the browser
--     (authenticated role) by the supplier dashboard
--     (components/pages/contractor-pages/supplier.tsx): it reads
--     product_inventory joined to products filtered by the active tenant,
--     reads products joined from order_items, and updates
--     product_inventory.available_qty. So these tables cannot simply be
--     revoked from `authenticated`; they are scoped to the caller's tenant
--     instead, using the existing public.can_access_tenant() helper
--     (active tenant_memberships row, or admin) -- the same pattern as
--     lighting_products_select_accessible. Deliberately NOT
--     current_tenant_id(): that falls back to users.default_tenant_id,
--     which users can edit on their own profile
--     (see db/protect_user_profile_columns.sql), so it must never be an
--     authorisation input.
--   * payment_records is only touched by the Nest API
--     (apps/api/src/modules/payments/payments.service.ts) through
--     SupabaseAdminService.getClient(), i.e. the service_role key, which
--     bypasses RLS. No web/mobile code references it. So it gets the same
--     treatment as price_list_items / quotations / phone_otp_codes:
--     RLS enabled, no policies, all grants revoked from anon/authenticated.
--
-- Before running, check for legacy products with no tenant -- after this
-- migration they are visible to admins only (can_access_tenant(NULL) is
-- false for everyone else), so assign them a tenant first if the supplier
-- dashboard still needs them:
--   SELECT count(*) FROM public.products WHERE tenant_id IS NULL;
-- Also confirm each supplier user has an active tenant_memberships row for
-- the tenant whose stock they manage, or their inventory list will be empty.
--
-- Apply in the Supabase SQL editor. Roll back by re-creating the old
-- policies quoted above (not recommended) and, for payment_records,
-- ALTER TABLE ... DISABLE ROW LEVEL SECURITY + re-granting access.

BEGIN;

-- ---------------------------------------------------------------------------
-- products: read only your own tenant's catalogue (admins: everything)
-- ---------------------------------------------------------------------------

ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS products_read ON public.products;
CREATE POLICY products_read ON public.products
  FOR SELECT TO authenticated
  USING (public.can_access_tenant(tenant_id));

-- Unchanged from before, recreated so the end state is fully described here:
-- only admins may insert/update/delete products (any tenant).
DROP POLICY IF EXISTS products_admin_write ON public.products;
CREATE POLICY products_admin_write ON public.products
  FOR ALL TO authenticated
  USING (public.is_admin_user())
  WITH CHECK (public.is_admin_user());

-- anon never needs this table. authenticated keeps DML grants because the
-- policies above (admin write / tenant read) are what scope them; this also
-- strips TRUNCATE/REFERENCES/TRIGGER if they were ever granted.
REVOKE ALL ON public.products FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.products TO authenticated;
GRANT ALL ON public.products TO service_role;

-- ---------------------------------------------------------------------------
-- product_inventory: no tenant_id column, so scope through the product.
-- Suppliers may update stock only for products in a tenant they belong to.
-- ---------------------------------------------------------------------------

ALTER TABLE public.product_inventory ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS product_inventory_read ON public.product_inventory;
CREATE POLICY product_inventory_read ON public.product_inventory
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.products p
    WHERE p.id = product_inventory.product_id
      AND public.can_access_tenant(p.tenant_id)
  ));

-- Was: any supplier could update any row. Now: supplier role AND the
-- product belongs to a tenant the supplier is an active member of.
-- WITH CHECK repeats the test so a row cannot be re-pointed (product_id
-- changed) at another tenant's product.
-- Note: this still lets a supplier change reserved_qty / reorder_level,
-- not just available_qty as the UI does; column-level restriction is not
-- possible via grants alone because admins share the `authenticated` role.
-- Add a BEFORE UPDATE trigger if that ever needs locking down.
DROP POLICY IF EXISTS product_inventory_supplier_update ON public.product_inventory;
CREATE POLICY product_inventory_supplier_update ON public.product_inventory
  FOR UPDATE TO authenticated
  USING (
    public.current_profile_role() = 'supplier'::public.user_role
    AND EXISTS (
      SELECT 1 FROM public.products p
      WHERE p.id = product_inventory.product_id
        AND public.can_access_tenant(p.tenant_id)
    )
  )
  WITH CHECK (
    public.current_profile_role() = 'supplier'::public.user_role
    AND EXISTS (
      SELECT 1 FROM public.products p
      WHERE p.id = product_inventory.product_id
        AND public.can_access_tenant(p.tenant_id)
    )
  );

-- Unchanged from before, recreated for a fully described end state.
DROP POLICY IF EXISTS product_inventory_admin_write ON public.product_inventory;
CREATE POLICY product_inventory_admin_write ON public.product_inventory
  FOR ALL TO authenticated
  USING (public.is_admin_user())
  WITH CHECK (public.is_admin_user());

REVOKE ALL ON public.product_inventory FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.product_inventory TO authenticated;
GRANT ALL ON public.product_inventory TO service_role;

-- ---------------------------------------------------------------------------
-- payment_records: API (service_role) only. RLS on, no policies, no grants
-- for anon/authenticated -- the same pattern as db/price_list.sql.
-- Any pre-existing policies are dropped so none can silently re-open it.
-- ---------------------------------------------------------------------------

ALTER TABLE public.payment_records ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  pol record;
BEGIN
  FOR pol IN
    SELECT policyname FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'payment_records'
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.payment_records', pol.policyname);
  END LOOP;
END $$;

REVOKE ALL ON public.payment_records FROM anon, authenticated;
GRANT ALL ON public.payment_records TO service_role;

COMMIT;

-- ---------------------------------------------------------------------------
-- Verification (run manually in the SQL editor after applying; all three
-- tables must show rowsecurity = true, products/product_inventory must list
-- only the policies created above, payment_records must list none, and
-- anon/authenticated must have no grants on payment_records):
--
--   SELECT tablename, rowsecurity FROM pg_tables
--   WHERE schemaname = 'public'
--     AND tablename IN ('products', 'product_inventory', 'payment_records')
--   ORDER BY tablename;
--
--   SELECT tablename, policyname, cmd, roles, qual, with_check
--   FROM pg_policies
--   WHERE schemaname = 'public'
--     AND tablename IN ('products', 'product_inventory', 'payment_records')
--   ORDER BY tablename, policyname;
--
--   SELECT table_name, grantee, privilege_type
--   FROM information_schema.role_table_grants
--   WHERE table_schema = 'public'
--     AND table_name IN ('products', 'product_inventory', 'payment_records')
--     AND grantee IN ('anon', 'authenticated')
--   ORDER BY table_name, grantee, privilege_type;
--
--   -- Legacy rows that became admin-only (assign a tenant if still needed):
--   SELECT count(*) FROM public.products WHERE tenant_id IS NULL;
--
-- Then smoke-test as real users: sign in as a supplier and confirm the
-- supplier dashboard still lists that tenant's inventory and can save a
-- quantity; sign in as a customer and confirm a direct PostgREST query for
-- another tenant's products / any payment_records returns no rows.
-- ---------------------------------------------------------------------------
