import { DossiersAPIService } from '@dossier-wiki/cloud-sdk';
import { DossiersOSAPIService } from '@dossier-wiki/os-sdk';

export const dossiersAPIService = new DossiersAPIService({
    apiKey: process.env.DOSSIERS_API_KEY!,
});

export const dossiersOSAPIService = new DossiersOSAPIService({
    baseUrl: process.env.DOSSIERS_OS_BASE_URL!,
    apiKey: process.env.DOSSIERS_OS_API_KEY!,
});
