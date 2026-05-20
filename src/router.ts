import { DossiersWebhookEventTypes, DossiersWebhookRouter } from '@dossier-wiki/cloud-sdk';
import type { IdDocFileAttachmentInput } from '@dossier-wiki/os-sdk';

// clients
import { dossiersAPIService, dossiersOSAPIService } from './clients';

// helpers
import type { PendingAttachment } from './helpers/document.parser';
import { formatValidationComment, resolveExtractedDocument } from './helpers/document.parser';

const dossiersWebhookRouter = new DossiersWebhookRouter(process.env.DOSSIERS_WEBHOOK_SECRET!);

dossiersWebhookRouter.on(DossiersWebhookEventTypes.SYSTEM_TEST_EVENT, (body) => {
    console.log('SYSTEM_TEST_EVENT', body);
});

dossiersWebhookRouter.on(
    DossiersWebhookEventTypes.DOCUMENT_VERIFICATION_INSTANCE_CREATED,
    ({ data }) => {
        console.log(
            'DOCUMENT_VERIFICATION_INSTANCE_CREATED',
            data.processorId,
            data.documentProcessorInstanceId,
        );
    },
);

dossiersWebhookRouter.on(
    DossiersWebhookEventTypes.DOCUMENT_VERIFICATION_INSTANCE_COMPLETED,
    async ({ data }) => {
        try {
            if (data.processorId !== 'SRI_LANKA_ID') throw new Error('Invalid processor ID');

            // fetch the full document processing instance
            const instance = await dossiersAPIService.getDocumentProcessingInstance(
                data.documentProcessorInstanceId,
            );
            const result = instance.result;

            if (!result?.validation.passed) return;

            // retrieve external customer id from the metadata field
            const externalCustomerId = instance?.metadata?.externalCustomerId as string;
            if (!externalCustomerId) return;

            // fetch customer from the DossierOS instance
            const customer = await dossiersOSAPIService.individuals.get(externalCustomerId, {
                isExternal: true,
            });

            if (!customer) {
                console.error('Customer not found for external customer ID:', externalCustomerId);
                return;
            }

            const attachments: PendingAttachment[] = instance.files.flatMap((file) => {
                const entries: PendingAttachment[] = [
                    {
                        fileUrl: file.original.url,
                        note: `Original document — ${file.original.filename}`,
                    },
                ];
                if (file.cropped) {
                    entries.push({
                        fileUrl: file.cropped.url,
                        note: `Cropped document — ${file.cropped.filename}`,
                    });
                }
                for (const face of file.detectedFaces ?? []) {
                    entries.push({
                        fileUrl: face.url,
                        note: `Cropped face — ${face.filename}`,
                    });
                }
                return entries;
            });

            // map the document instance to the usage format
            const resolved = resolveExtractedDocument(result, { attachments });

            // create a rich text comment with a summary of the validation results
            const commentBody = formatValidationComment(result, resolved);
            for (const doc of resolved.identificationDocuments) {
                const { pendingAttachments, ...rest } = doc;
                const created =
                    await dossiersOSAPIService.individuals.identificationDocuments.create(
                        customer.id,
                        {
                            ...rest,
                            ...(pendingAttachments && pendingAttachments.length > 0
                                ? { attachments: toIdDocAttachments(pendingAttachments) }
                                : {}),
                        },
                    );

                await dossiersOSAPIService.identificationDocuments.comments.create(created.id, {
                    body: commentBody,
                });
            }

            // Push each detected face onto the individual as a separate face image.
            const detectedFaces = instance.files.flatMap((f) => f.detectedFaces ?? []);
            for (const face of detectedFaces) {
                await dossiersOSAPIService.individuals.faceImages.add(customer.id, {
                    fileUrl: face.url,
                    note: `Detected on ${result.documentTypeID} (${face.filename})`,
                });
            }

            // delete the instance from the cloud service
            await dossiersAPIService.deleteDocumentProcessingInstance(
                data.documentProcessorInstanceId,
            );
        } catch (error) {
            console.error('Error processing document verification instance:', error);
            throw error;
        }
    },
);

/**
 * Translates URL-pending attachments into `IdDocFileAttachmentInput[]` by passing
 * the URL through to the server. The OS API resolves each `fileUrl` into a
 * CustomerFile inside the target customer, so no client-side upload is needed.
 */
function toIdDocAttachments(pending: PendingAttachment[]): IdDocFileAttachmentInput[] {
    return pending.map((att) => ({
        fileUrl: att.fileUrl,
        ...(att.note ? { note: att.note } : {}),
    }));
}

export default dossiersWebhookRouter;
