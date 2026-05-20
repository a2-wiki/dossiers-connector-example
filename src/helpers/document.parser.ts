import type {
    DocumentProcessingResult,
    DocumentProcessingTransliteratedField,
    DocumentProcessingValidation,
} from '@dossier-wiki/cloud-sdk';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Subject extracted from a processed identification document. Shaped to feed
 * directly into `os.individuals.create(...)` / `update(...)`.
 */
export interface ResolvedDocumentSubject {
    fullName?: string;
    /**
     * Non-English original-language renderings of `fullName` (e.g. Sinhala/Tamil
     * scripts on a Sri Lankan NIC). Deduped and stripped of empty values.
     */
    aliases: string[];
    dateOfBirth?: string;
    /** ISO 3166-1 alpha-3 country code. */
    nationality?: string;
    sex?: string;
    placeOfBirth?: string;
    address?: string;
}

/**
 * URL-based attachment awaiting upload to the platform file store. The
 * connector translates these to `IdDocFileAttachmentInput[]` (fileId-based)
 * before posting to the OS API.
 */
export interface PendingAttachment {
    fileUrl: string;
    note?: string;
}

/**
 * Identification document shaped like `CreateIdentificationDocumentInput` from
 * the OS SDK, except attachments are URL-pending and get uploaded by the caller
 * before the create call. Field set mirrors `CreateIdentificationDocumentInput`
 * 1:1 (minus the customerId, which the caller supplies at create time).
 */
export interface ResolvedIdentificationDocument {
    type: string;
    number: string;
    country: string;
    dateOfIssue?: string;
    expiryDate?: string;
    /** Full name as printed on the document, transliterated into English. */
    fullNameEn?: string;
    /** Additional name variants in other scripts/languages. */
    transliterationNames?: string[];
    dateOfBirth?: string;
    /** Sex/gender as printed on the document (free-form). */
    sex?: string;
    /**
     * Free-form key/value metadata extracted from the document — used to surface
     * holder attributes that don't have first-class fields on the OS schema
     * (nationality, placeOfBirth, raw printed address, etc.).
     */
    other?: Record<string, unknown>;
    tags?: string[];
    notes?: string;
    pendingAttachments?: PendingAttachment[];
}

export interface ResolvedDocument {
    documentTypeID: string;
    subject: ResolvedDocumentSubject;
    identificationDocuments: ResolvedIdentificationDocument[];
}

export interface ReferencedDocumentMapping {
    /** OS identification document `type`, e.g. `national_id`, `passport`. */
    type: string;
    /** Key in `normalizedData` that holds this reference's number. */
    numberField: string;
}

export interface DocumentTypeMapping {
    primaryType: string;
    primaryNumberField: string;
    /**
     * Additional identification documents that may appear on the primary document
     * (e.g. a driver's licence that prints the holder's NIC number).
     */
    references?: ReferencedDocumentMapping[];
}

export interface ResolveOptions {
    /** Merged on top of the built-in mapping table. */
    mappings?: Record<string, DocumentTypeMapping>;
    /** Fallback ISO 3166-1 alpha-3 country when `normalizedData.issuingCountry` is absent. */
    fallbackCountry?: string;
    /** Attached to every produced identification document (e.g. cropped image URLs). */
    attachments?: PendingAttachment[];
}

// ---------------------------------------------------------------------------
// Built-in document-type mappings
//
// The `SRI_LANKA_ID` processor (https://docs.dossiers.wiki/document-verification)
// emits one of these `documentTypeID` values depending on which template the
// uploaded document matched:
//
//   LKA_NIC_NEW             — 12-digit National ID (new format)
//   LKA_NIC_OLD             — 9-digit + V/X National ID (old format)
//   LKA_PASSPORT            — Sri Lankan passport identification page
//   LKA_DRIVERS_LICENSE     — Driver's licence (new format)
//   LKA_DRIVERS_LICENSE_OLD — Driver's licence (old format)
//
// Schema convention from the underlying processor template:
//   • `idNumber`  — document's own primary number (NIC, passport, or licence)
//   • `nicNumber` — NIC number, populated when the document either IS the NIC
//                   or carries the holder's NIC alongside its own number
//
// For an NIC, `idNumber === nicNumber`, so the dedupe in
// `buildIdentificationDocuments` collapses them into a single `national_id`
// entry. For a DL or passport that prints the holder's NIC, two entries are
// produced.
// ---------------------------------------------------------------------------

const DEFAULT_MAPPINGS: Record<string, DocumentTypeMapping> = {
    LKA_NIC_NEW: {
        primaryType: 'national_id',
        primaryNumberField: 'idNumber',
    },
    LKA_NIC_OLD: {
        primaryType: 'national_id',
        primaryNumberField: 'idNumber',
    },
    LKA_PASSPORT: {
        primaryType: 'passport',
        primaryNumberField: 'idNumber',
        references: [{ type: 'national_id', numberField: 'nicNumber' }],
    },
    LKA_DRIVERS_LICENSE: {
        primaryType: 'drivers_license',
        primaryNumberField: 'idNumber',
        references: [{ type: 'national_id', numberField: 'nicNumber' }],
    },
    LKA_DRIVERS_LICENSE_OLD: {
        primaryType: 'drivers_license',
        primaryNumberField: 'idNumber',
        references: [{ type: 'national_id', numberField: 'nicNumber' }],
    },
};

const COUNTRY_BY_TYPE_PREFIX: Record<string, string> = {
    LKA: 'LKA',
    SRI_LANKA: 'LKA',
    USA: 'USA',
    GBR: 'GBR',
};

// ---------------------------------------------------------------------------
// Main resolver
// ---------------------------------------------------------------------------

export function resolveExtractedDocument(
    result: DocumentProcessingResult,
    options: ResolveOptions = {},
): ResolvedDocument {
    const mappings = { ...DEFAULT_MAPPINGS, ...options.mappings };
    const mapping = mappings[result.documentTypeID];
    if (!mapping) {
        throw new Error(
            `resolveExtractedDocument: no mapping registered for documentTypeID "${result.documentTypeID}". ` +
                `Pass it via options.mappings or extend DEFAULT_MAPPINGS.`,
        );
    }

    const normalized = (result.normalizedData ?? {}) as Record<string, unknown>;
    const country =
        readString(normalized, 'issuingCountry') ??
        options.fallbackCountry ??
        inferCountryFromTypeId(result.documentTypeID) ??
        'UNK';

    const subject = buildSubject(result, normalized);
    const identificationDocuments = buildIdentificationDocuments(
        normalized,
        mapping,
        country,
        subject,
        options.attachments,
    );

    return {
        documentTypeID: result.documentTypeID,
        subject,
        identificationDocuments,
    };
}

// ---------------------------------------------------------------------------
// Subject (with multilingual aliases)
// ---------------------------------------------------------------------------

function buildSubject(
    result: DocumentProcessingResult,
    normalized: Record<string, unknown>,
): ResolvedDocumentSubject {
    const fullName = readString(normalized, 'name');
    const aliases = collectNameAliases(result, fullName);

    return {
        ...(fullName ? { fullName } : {}),
        aliases,
        ...(readString(normalized, 'dateOfBirth')
            ? { dateOfBirth: readString(normalized, 'dateOfBirth') }
            : {}),
        ...(readString(normalized, 'nationality')
            ? { nationality: readString(normalized, 'nationality') }
            : {}),
        ...(readString(normalized, 'sex') ? { sex: readString(normalized, 'sex') } : {}),
        ...(readString(normalized, 'placeOfBirth')
            ? { placeOfBirth: readString(normalized, 'placeOfBirth') }
            : {}),
        ...(readString(normalized, 'address')
            ? { address: readString(normalized, 'address') }
            : {}),
    };
}

/**
 * Pulls non-English script variants of `name` out of the transliterated schema
 * field. Returns an empty array when the document only ships an English name.
 */
function collectNameAliases(
    result: DocumentProcessingResult,
    fullName: string | undefined,
): string[] {
    const nameField = (result.schema as Record<string, unknown> | undefined)?.['name'];
    if (!isTransliteratedField(nameField)) return [];

    const seen = new Set<string>();
    if (fullName) seen.add(normalizeForCompare(fullName));

    const aliases: string[] = [];
    for (const entry of nameField.originalTexts) {
        if (!entry?.originalText) continue;
        if (entry.originalTextLanguage?.toLowerCase() === 'eng') continue;
        const key = normalizeForCompare(entry.originalText);
        if (seen.has(key)) continue;
        seen.add(key);
        aliases.push(entry.originalText);
    }
    return aliases;
}

function isTransliteratedField(value: unknown): value is DocumentProcessingTransliteratedField {
    if (!value || typeof value !== 'object') return false;
    const v = value as Record<string, unknown>;
    return Array.isArray(v.originalTexts);
}

// ---------------------------------------------------------------------------
// Identification documents (with cross-referenced numbers)
// ---------------------------------------------------------------------------

function buildIdentificationDocuments(
    normalized: Record<string, unknown>,
    mapping: DocumentTypeMapping,
    country: string,
    subject: ResolvedDocumentSubject,
    attachments: PendingAttachment[] | undefined,
): ResolvedIdentificationDocument[] {
    const dateOfIssue = readString(normalized, 'dateOfIssue');
    const expiryDate =
        readString(normalized, 'expiryDate') ?? readString(normalized, 'dateOfExpiry');

    // Holder attributes that don't have first-class fields on the OS schema get
    // surfaced under `other` so they're persisted but not coerced into invalid
    // shapes (e.g. parsing a free-text address into AddressInput would be unreliable).
    const other: Record<string, unknown> = {};
    if (subject.nationality) other.nationality = subject.nationality;
    if (subject.placeOfBirth) other.placeOfBirth = subject.placeOfBirth;
    if (subject.address) other.printedAddress = subject.address;
    const hasOther = Object.keys(other).length > 0;

    const out: ResolvedIdentificationDocument[] = [];
    const seen = new Set<string>();

    const push = (type: string, numberField: string) => {
        const number = readString(normalized, numberField);
        if (!number) return;
        const key = `${type}:${number}`;
        if (seen.has(key)) return;
        seen.add(key);
        out.push({
            type,
            number,
            country,
            ...(dateOfIssue ? { dateOfIssue } : {}),
            ...(expiryDate ? { expiryDate } : {}),
            ...(subject.fullName ? { fullNameEn: subject.fullName } : {}),
            ...(subject.aliases.length > 0 ? { transliterationNames: subject.aliases } : {}),
            ...(subject.dateOfBirth ? { dateOfBirth: subject.dateOfBirth } : {}),
            ...(subject.sex ? { sex: subject.sex } : {}),
            ...(hasOther ? { other } : {}),
            ...(attachments ? { pendingAttachments: attachments } : {}),
        });
    };

    push(mapping.primaryType, mapping.primaryNumberField);
    for (const ref of mapping.references ?? []) push(ref.type, ref.numberField);

    return out;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function readString(data: Record<string, unknown>, key: string): string | undefined {
    const value = data[key];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function normalizeForCompare(value: string): string {
    return value.trim().toLowerCase();
}

function inferCountryFromTypeId(documentTypeID: string): string | undefined {
    const upper = documentTypeID.toUpperCase();
    const prefixes = Object.keys(COUNTRY_BY_TYPE_PREFIX).sort((a, b) => b.length - a.length);
    for (const prefix of prefixes) {
        if (upper.startsWith(prefix)) return COUNTRY_BY_TYPE_PREFIX[prefix];
    }
    return undefined;
}

// ---------------------------------------------------------------------------
// Validation-comment formatter
//
// Renders a Markdown summary of the document-verification result + the resolved
// subject/documents. Suitable for posting as a comment on the created
// identification document via `sdk.identificationDocuments.comments.create`.
// ---------------------------------------------------------------------------

export function formatValidationComment(
    result: DocumentProcessingResult,
    resolved: ResolvedDocument,
): string {
    const sections: string[] = [];

    sections.push(`# Document Verification — \`${escapeCell(result.documentTypeID)}\``);

    sections.push(
        [
            '## Outcome',
            '',
            '| Stage | Passed | Status | Reasoning |',
            '| --- | --- | --- | --- |',
            `| Validation | ${boolMark(result.validation.passed)} | \`${escapeCell(result.validation.status)}\` | ${escapeCell(result.validation.reasoning)} |`,
            `| Extraction | ${boolMark(result.extraction.passed)} | \`${escapeCell(result.extraction.status)}\` | ${escapeCell(result.extraction.reasoning)} |`,
        ].join('\n'),
    );

    const validationRules = renderRulesTable('Validation rules', result.validation);
    if (validationRules) sections.push(validationRules);

    const extractionRules = renderRulesTable('Extraction rules', result.extraction);
    if (extractionRules) sections.push(extractionRules);

    const userErrors = [
        ...(result.validation.userErrorMessages ?? []),
        ...(result.extraction.userErrorMessages ?? []),
    ];
    if (userErrors.length > 0) {
        sections.push(['## Reviewer notes', '', ...userErrors.map((m) => `- ${m}`)].join('\n'));
    }

    const subjectRows = subjectToRows(resolved.subject);
    if (subjectRows.length > 0) {
        sections.push(
            [
                '## Resolved subject',
                '',
                '| Field | Value |',
                '| --- | --- |',
                ...subjectRows.map(([k, v]) => `| ${k} | ${escapeCell(v)} |`),
            ].join('\n'),
        );
    }

    if (resolved.identificationDocuments.length > 0) {
        sections.push(
            [
                '## Resolved identification documents',
                '',
                '| Type | Number | Country | Issued | Expires |',
                '| --- | --- | --- | --- | --- |',
                ...resolved.identificationDocuments.map(
                    (d) =>
                        `| ${escapeCell(d.type)} | ${escapeCell(d.number)} | ${escapeCell(d.country)} | ${escapeCell(d.dateOfIssue ?? '—')} | ${escapeCell(d.expiryDate ?? '—')} |`,
                ),
            ].join('\n'),
        );
    }

    return sections.join('\n\n');
}

function renderRulesTable(title: string, v: DocumentProcessingValidation): string | null {
    const passed = v.rulesPassed ?? [];
    const failed = v.rulesFailed ?? [];
    const ignored = v.rulesIgnored ?? [];
    if (passed.length + failed.length + ignored.length === 0) return null;

    const rows: string[] = [];
    for (const r of passed) rows.push(ruleRow(r, 'pass'));
    for (const r of failed) rows.push(ruleRow(r, 'fail'));
    for (const r of ignored) rows.push(ruleRow(r, 'ignored'));

    return [
        `## ${title}`,
        '',
        '| Rule | Outcome | Confidence | Level |',
        '| --- | --- | --- | --- |',
        ...rows,
    ].join('\n');
}

function ruleRow(
    r: { id: string; confidence: number; errorLevel?: string },
    outcome: 'pass' | 'fail' | 'ignored',
): string {
    return `| \`${escapeCell(r.id)}\` | ${outcome} | ${formatConfidence(r.confidence)} | ${r.errorLevel ?? '—'} |`;
}

function subjectToRows(s: ResolvedDocumentSubject): Array<[string, string]> {
    const rows: Array<[string, string | undefined]> = [
        ['Full name (EN)', s.fullName],
        ['Aliases', s.aliases.length > 0 ? s.aliases.join(', ') : undefined],
        ['Date of birth', s.dateOfBirth],
        ['Nationality', s.nationality],
        ['Sex', s.sex],
        ['Place of birth', s.placeOfBirth],
        ['Printed address', s.address],
    ];
    return rows.filter((row): row is [string, string] => Boolean(row[1]));
}

function boolMark(b: boolean): string {
    return b ? 'Yes' : 'No';
}

function formatConfidence(c: number): string {
    if (!Number.isFinite(c)) return '—';
    return `${Math.round(c * 100)}%`;
}

function escapeCell(value: string): string {
    return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}
