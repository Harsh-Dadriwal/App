import { createSitesGateway } from "@mahalaxmi/core/gateway/sites-gateway";
import { backendRequest } from "@/lib/backend/http";

const gateway = createSitesGateway({ backendRequest });

export const listManagedSites = gateway.listManagedSites;
export const listSiteProfessionals = gateway.listSiteProfessionals;
export const verifySite = gateway.verifySite;
export const assignToSite = gateway.assignToSite;
export const removeFromSite = gateway.removeFromSite;
