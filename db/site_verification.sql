-- Site verification and private professional directory
-- 1. Sites customers add start as "pending"; an admin checks the site is real and marks it
--    verified (or rejected with a reason). Only verified sites can be given an electrician
--    or architect, or appear in the new-projects lists for bidding. If the customer later
--    changes a verified site's name or address, it goes back to pending.
-- 2. Customers no longer see every electrician and architect: a person's profile is visible
--    only to themselves, admins, and people they share an active site with.

BEGIN;

ALTER TABLE public.sites ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE public.sites DROP CONSTRAINT IF EXISTS sites_verification_status_check;
ALTER TABLE public.sites ADD CONSTRAINT sites_verification_status_check CHECK (verification_status IN ('pending', 'verified', 'rejected'));
ALTER TABLE public.sites ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;
ALTER TABLE public.sites ADD COLUMN IF NOT EXISTS verified_by UUID REFERENCES public.users(id) ON DELETE SET NULL;
ALTER TABLE public.sites ADD COLUMN IF NOT EXISTS verification_note TEXT;
CREATE INDEX IF NOT EXISTS idx_sites_verification ON public.sites (tenant_id, verification_status, created_at DESC);

-- Only admins (or the API's service role) can decide verification. Customers' edits to the
-- name or address of a checked site send it back for checking.
CREATE OR REPLACE FUNCTION public.guard_site_verification()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  privileged BOOLEAN := COALESCE(auth.role(), '') = 'service_role' OR public.is_admin_user();
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NOT privileged THEN
      NEW.verification_status := 'pending';
      NEW.verified_at := NULL;
      NEW.verified_by := NULL;
      NEW.verification_note := NULL;
    END IF;
    RETURN NEW;
  END IF;

  IF NOT privileged THEN
    NEW.verification_status := OLD.verification_status;
    NEW.verified_at := OLD.verified_at;
    NEW.verified_by := OLD.verified_by;
    NEW.verification_note := OLD.verification_note;
    IF OLD.verification_status <> 'pending' AND (
      NEW.site_name IS DISTINCT FROM OLD.site_name OR
      NEW.site_address_line1 IS DISTINCT FROM OLD.site_address_line1 OR
      NEW.site_address_line2 IS DISTINCT FROM OLD.site_address_line2 OR
      NEW.city IS DISTINCT FROM OLD.city OR
      NEW.state IS DISTINCT FROM OLD.state OR
      NEW.postal_code IS DISTINCT FROM OLD.postal_code
    ) THEN
      NEW.verification_status := 'pending';
      NEW.verified_at := NULL;
      NEW.verified_by := NULL;
      NEW.verification_note := 'Address changed by the customer; needs checking again.';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS sites_guard_verification ON public.sites;
CREATE TRIGGER sites_guard_verification
  BEFORE INSERT OR UPDATE ON public.sites
  FOR EACH ROW EXECUTE FUNCTION public.guard_site_verification();

-- An electrician or architect can only be put on a site the shop has verified.
CREATE OR REPLACE FUNCTION public.require_verified_site_for_assignment()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path TO 'public'
AS $$
BEGIN
  IF NEW.status = 'active' AND NOT EXISTS (
    SELECT 1 FROM public.sites s WHERE s.id = NEW.site_id AND s.verification_status = 'verified'
  ) THEN
    RAISE EXCEPTION 'This site has not been verified yet. Verify it before assigning an electrician or architect.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS site_assignments_require_verified_site ON public.site_assignments;
CREATE TRIGGER site_assignments_require_verified_site
  BEFORE INSERT OR UPDATE OF status, site_id ON public.site_assignments
  FOR EACH ROW EXECUTE FUNCTION public.require_verified_site_for_assignment();

-- New-project lists for bidding only show verified sites.
CREATE OR REPLACE VIEW public.vw_electrician_new_projects AS
 SELECT s.id AS site_id, s.site_code, s.site_name, s.project_type, s.city, s.state, s.area_sqft, s.architect_required,
        s.approval_mode, s.estimated_budget, s.status, s.description, s.created_at,
        customer.id AS customer_id, customer.full_name AS customer_name, customer.phone AS customer_phone, s.tenant_id
   FROM sites s
   JOIN users customer ON customer.id = s.customer_id
  WHERE s.status = 'open_for_bidding'::site_status
    AND s.verification_status = 'verified'
    AND NOT EXISTS (SELECT 1 FROM site_assignments sa WHERE sa.site_id = s.id AND sa.role = 'electrician'::assignment_role AND sa.status = 'active'::assignment_status);

CREATE OR REPLACE VIEW public.vw_architect_new_projects AS
 SELECT s.id AS site_id, s.site_code, s.site_name, s.project_type, s.city, s.state, s.area_sqft, s.architect_required,
        s.approval_mode, s.estimated_budget, s.status, s.description, s.created_at,
        customer.id AS customer_id, customer.full_name AS customer_name, customer.phone AS customer_phone, s.tenant_id
   FROM sites s
   JOIN users customer ON customer.id = s.customer_id
  WHERE s.status = 'open_for_bidding'::site_status
    AND s.verification_status = 'verified'
    AND s.architect_required = true
    AND NOT EXISTS (SELECT 1 FROM site_assignments sa WHERE sa.site_id = s.id AND sa.role = 'architect'::assignment_role AND sa.status = 'active'::assignment_status);

-- True when the signed-in person and target_user_id work on the same site: customer and
-- their assigned professional, or two professionals on one site.
CREATE OR REPLACE FUNCTION public.shares_active_site_with(target_user_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
  WITH me AS (SELECT public.current_profile_id() AS id)
  SELECT EXISTS (
    SELECT 1
    FROM public.sites s
    JOIN public.site_assignments sa ON sa.site_id = s.id AND sa.status = 'active'
    CROSS JOIN me
    WHERE (s.customer_id = me.id AND sa.user_id = target_user_id)
       OR (s.customer_id = target_user_id AND sa.user_id = me.id)
       OR (sa.user_id = me.id AND EXISTS (
             SELECT 1 FROM public.site_assignments other
             WHERE other.site_id = s.id AND other.status = 'active' AND other.user_id = target_user_id))
  );
$$;

REVOKE ALL ON FUNCTION public.shares_active_site_with(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.shares_active_site_with(UUID) TO authenticated, service_role;

DROP POLICY IF EXISTS users_select_self_or_verified_directory ON public.users;
DROP POLICY IF EXISTS users_select_self_admin_or_site_team ON public.users;
CREATE POLICY users_select_self_admin_or_site_team ON public.users
  FOR SELECT
  USING (
    (SELECT auth.uid()) = auth_user_id
    OR id = public.current_profile_id()
    OR public.is_admin_user()
    OR public.shares_active_site_with(id)
  );

COMMIT;
