import { CONFLICT_FILE_SUFFIX } from "./constants";
import { localEnrichmentSnapshot } from "./enrichment/state";
import { t } from "../../lang/ui";
import { type MetadataCache, Notice } from "obsidian";
import type KeepSidianPlugin from "@app/main";
import {
	normalizeNote,
	PreNormalizedNote,
	extractFrontmatter,
	mergeSuggestedTags,
	getSuggestedTagUpdate,
} from "./domain/note";
import { handleDuplicateNotes } from "./domain/compare";
import { captureLocalMedia, isLocalStateUnchanged, stampLocalBaseline, storedLocalBaseline, type MediaBaseline } from "./domain/local-state";
import { hasPendingUpload, remoteBaseline, resolveDownloadMerge, withSyncState, withRemoteRevision } from "./domain/sync-state";
import { getArchivedNoteUpdate, getDownloadFrontmatter, isArchivedDownload } from "./domain/archive";
import type { KeepArchivedStatus } from "../../types/subscription";
// Import via legacy google path so tests can spy on this module
import { processAttachments, type AttachmentFailure } from "../keep/io/attachments";
import type { NoteImportOptions } from "@ui/modals/NoteImportOptionsModal";
import { reserveConflictPath } from "./io/conflict-path";
import { assertRelativePath, equivalentPath, withPathLock } from "@services/portable-path";
import { buildFrontmatterWithSyncDate, wrapMarkdown } from "./frontmatter";
import { ensurePascalCaseFrontmatter } from "./migrations/fixFrontmatterCasing";
import {
	dirnameSafe,
	ensureFolder,
	ensureParentFolderForFile,
	mediaFolderPath,
	normalizePathSafe,
} from "@services/paths";
import { resolveNoteFolder, resolveNotePath } from "@services/note-path-resolver";
import { flushLogSync, logSync } from "@app/logging";
import type { GoogleKeepImportResponse, PremiumFeatureFlags, SyncFilters } from "@integrations/server/keepApi";
import type { DownloadScope, MergeAction, SyncPlan, SyncPlanAction, SyncPlanEntry } from "@types";
import { NetworkError, ParseError } from "@services/errors";
import { SyncCancellationError } from "@app/sync-cancel";
import {
	fetchNotes as apiFetchNotes,
	fetchNotesWithPremiumFeatures as apiFetchNotesWithPremium,
	getReplayEpoch,
} from "@integrations/server/keepApi";
import { findExistingKeepNotePath } from "./domain/noteLookup";
import {
	buildExistingKeepNoteIndex,
	updateExistingKeepNoteIndex,
	assertKeepNoteIdentity,
	type ExistingKeepNoteIndex,
} from "./domain/noteLookup";
import { appendPerfTrace } from "@app/perf-trace";
import { withManagedImageEmbeds } from "./domain/attachmentEmbeds";
import { safeSyncError, type SyncAttempt } from "@app/sync-attempt";
import { ACCESS_V1_ENABLED } from "@integrations/google/accessV1Auth";
import { retryDownload, isTransientDownloadError } from "./download-retry";
import { resolveDownloadDateWindow } from "./download-date-window";
import { KEEPSIDIAN_SERVER_URL } from "../../config";
import { getDeletionLedger } from "./local-deletions/ledger";
import { assertDownloadIdentityPresentOrUntracked } from "./local-deletions/download";
import { enrichImportNotes, fetchFirstFlags } from "./enrichment/reuse";
import { hasRecoverableEnrichment, getEnrichmentLedger } from "./enrichment/ledger";
import type { LegacyTagConsent } from "./enrichment/consent";

const LAST_SUCCESSFUL_SYNC_DATE_KEY = "KeepSidianLastSuccessfulSyncDate";
const NOTE_LOG_BATCH_KEY = "sync:notes";
const NOTE_LOG_BATCH_SIZE = 50;
const FETCH_NOTES_PAGE_LIMIT = 100;
interface Preparation {
	identity: string;
	created: number;
	lastActive: number;
	operationId?: string;
	featureFlags?: PremiumFeatureFlags;
	legacyTagConsent?: LegacyTagConsent;
	originalAttemptId?: string;
	notes: PreNormalizedNote[];
	offset: number;
	cursor?: string;
	filters?: SyncFilters;
	completionDate?: string;
	page: number;
	usingCursor: boolean;
	total?: number;
	seenCursors: Set<string>;
	active: boolean;
	restarts?: number;
}
const preparations = new WeakMap<KeepSidianPlugin, Preparation>();
const preparingPlugins = new WeakSet<KeepSidianPlugin>();
export class RecoverablePreparationError extends NetworkError {
	constructor(cause: NetworkError) {
		super(
			"Download paused. Start sync again with the same options to resume your original date range. Nothing has been imported.",
			cause.status,
			cause
		);
	}
}
const NOTE_SAVE_CONCURRENCY = 4;
const NOTE_PERF_LOG_INTERVAL = 25;
const NOTE_PERF_SLOW_THRESHOLD_MS = 1_500;
const NOTE_LOG_BATCH_OPTIONS = {
	batchKey: NOTE_LOG_BATCH_KEY,
	batchSize: NOTE_LOG_BATCH_SIZE,
} as const;

type NoteSaveAction = "skipped" | "skipped-conflict" | "created" | "merged" | "conflict" | "overwritten" | "archived";

const SAVE_PLAN_ACTIONS: Record<NoteSaveAction, SyncPlanAction> = {
	skipped: "skipped-identical",
	"skipped-conflict": "skipped-conflict",
	created: "create",
	merged: "merge",
	conflict: "conflict-copy",
	overwritten: "overwrite",
	archived: "overwrite",
};

interface NoteSaveMetrics {
	action: NoteSaveAction;
	notePath?: string;
	totalDurationMs: number;
	resolveExistingPathDurationMs: number;
	existsCheckDurationMs: number;
	duplicateDecisionDurationMs: number;
	readExistingDurationMs: number;
	ensureParentFolderDurationMs: number;
	writeNoteDurationMs: number;
	attachmentDurationMs: number;
	attachmentFetchDurationMs: number;
	attachmentCompareDurationMs: number;
	attachmentWriteDurationMs: number;
	logDurationMs: number;
}

interface SaveBatchMetrics {
	processed: number;
	totalDurationMs: number;
	ensureParentFolderDurationMs: number;
	writeNoteDurationMs: number;
	attachmentDurationMs: number;
	duplicateDecisionDurationMs: number;
	logDurationMs: number;
}

function throwIfSyncCancelled(plugin: KeepSidianPlugin): void {
	const cancelablePlugin = plugin as KeepSidianPlugin & {
		throwIfSyncCancelled?: () => void;
	};
	cancelablePlugin.throwIfSyncCancelled?.();
}

function getNowMs(): number {
	if (typeof performance !== "undefined" && typeof performance.now === "function") {
		return performance.now();
	}
	return Date.now();
}

function formatDurationMs(durationMs: number): string {
	return `${durationMs.toFixed(0)}ms`;
}

async function measureAsyncDuration(work: () => Promise<void>): Promise<number> {
	const startedAt = getNowMs();
	await work();
	return getNowMs() - startedAt;
}

function logPerformanceSummary(label: string, metrics: SaveBatchMetrics): void {
	if (metrics.processed === 0) {
		return;
	}

	const averageTotalMs = metrics.totalDurationMs / metrics.processed;
	const averageEnsureParentMs = metrics.ensureParentFolderDurationMs / metrics.processed;
	const averageWriteMs = metrics.writeNoteDurationMs / metrics.processed;
	const averageAttachmentMs = metrics.attachmentDurationMs / metrics.processed;
	const averageDuplicateMs = metrics.duplicateDecisionDurationMs / metrics.processed;
	const averageLogMs = metrics.logDurationMs / metrics.processed;
	logInfoIfNotTest(
		`[KeepSidian perf] ${label}: processed=${metrics.processed} avg_total=${formatDurationMs(averageTotalMs)} avg_duplicate=${formatDurationMs(averageDuplicateMs)} avg_ensure_parent=${formatDurationMs(averageEnsureParentMs)} avg_write=${formatDurationMs(averageWriteMs)} avg_attachments=${formatDurationMs(averageAttachmentMs)} avg_log=${formatDurationMs(averageLogMs)}`
	);
}

async function withKeyedLock<T>(locks: Map<string, Promise<void>>, key: string, work: () => Promise<T>): Promise<T> {
	const previous = locks.get(key) ?? Promise.resolve();
	let release!: () => void;
	const current = new Promise<void>((resolve) => {
		release = resolve;
	});
	const chained = previous.then(() => current);
	locks.set(key, chained);
	await previous;
	try {
		return await work();
	} finally {
		release();
		if (locks.get(key) === chained) {
			locks.delete(key);
		}
	}
}

function getVaultConfig(plugin: KeepSidianPlugin, key: string): unknown {
	const vault = plugin.app?.vault as { getConfig?: (configKey: string) => unknown } | undefined;
	if (vault?.getConfig) {
		try {
			return vault.getConfig(key);
		} catch {
			/* empty */
		}
	}
	return undefined;
}

function setVaultConfig(plugin: KeepSidianPlugin, key: string, value: unknown): void {
	const vault = plugin.app?.vault as { setConfig?: (configKey: string, configValue: unknown) => void } | undefined;
	if (vault?.setConfig) {
		try {
			vault.setConfig(key, value);
		} catch {
			/* empty */
		}
	}
}

export function getLastSuccessfulSyncDate(plugin: KeepSidianPlugin): string | undefined {
	const fromSettings = plugin.settings.keepSidianLastSuccessfulSyncDate;
	if (typeof fromSettings === "string" && fromSettings.trim().length > 0) {
		return fromSettings;
	}

	const fromVault = getVaultConfig(plugin, LAST_SUCCESSFUL_SYNC_DATE_KEY);
	if (typeof fromVault === "string" && fromVault.trim().length > 0) {
		return fromVault;
	}

	return undefined;
}

export function persistLastSuccessfulSyncDate(plugin: KeepSidianPlugin, isoString: string): void {
	const previous = getLastSuccessfulSyncDate(plugin);
	if (previous && Date.parse(previous) >= Date.parse(isoString)) return;
	plugin.settings.keepSidianLastSuccessfulSyncDate = isoString;
	setVaultConfig(plugin, LAST_SUCCESSFUL_SYNC_DATE_KEY, isoString);
}

/** Content can finish while a lost AI result keeps the incremental recovery window open. */
export async function commitLastSuccessfulSyncDate(plugin: KeepSidianPlugin, isoString: string): Promise<void> {
	try {
		if (await hasRecoverableEnrichment(plugin)) return;
	} catch {
		// Recovery metadata must not turn an already completed content sync into
		// failure. The ledger remains blocked for AI; this grants no paid retry.
		await logSync(plugin, "AI recovery metadata is unavailable. Content sync completed; AI remains blocked until its saved state is repaired.")
			.catch(() => console.warn("KeepSydian: unable to record the AI recovery metadata warning."));
	}
	persistLastSuccessfulSyncDate(plugin, isoString);
}

export interface SyncCallbacks {
	archivedStatus?: KeepArchivedStatus;
	attempt?: SyncAttempt;
	mergeAction?: MergeAction;
	onMergeConflict?: (notePath: string) => void;
	deferCheckpoint?: (date: string) => void;
	setTotalNotes?: (total: number) => void;
	reportProgress?: () => void;
	reportPlanProgress?: (processed: number, total?: number) => void;
	onEntrySaved?: (entryId: string, path: string) => void;
	onEntrySettled?: (entryId: string, success: boolean, outcome?: SyncPlanAction) => void;
	onAttachmentWarning?: (warning: SyncAttachmentWarning) => void;
	onEnrichmentWarning?: () => void;
}

export interface SyncAttachmentWarning extends AttachmentFailure {
	noteTitle: string;
	notePath: string;
}

interface FetchImportNotesResult {
	notes: PreNormalizedNote[];
	completionDate?: string;
}

export interface BuiltImportSyncPlan {
	archivedStatus?: KeepArchivedStatus;
	plan: SyncPlan;
	notes: PreNormalizedNote[];
	noteEntryIds: string[];
	completionDate?: string;
}

function logInfoIfNotTest(...args: unknown[]) {
	try {
		const isTest =
			typeof process !== "undefined" && (process.env?.NODE_ENV === "test" || !!process.env?.JEST_WORKER_ID);
		if (!isTest) {
			console.debug(...args);
		}
	} catch {
		// no-op
	}
}

async function fetchImportPageWithRetry(
	fetchFunction: (
		offset: number,
		limit: number,
		filters?: SyncFilters,
		cursor?: string
	) => Promise<GoogleKeepImportResponse>,
	offset: number,
	limit: number,
	filters?: SyncFilters,
	cursor?: string,
	attemptContext?: SyncAttempt,
	checkCancelled: () => void = () => {},
	enabled = true
): Promise<GoogleKeepImportResponse> {
	return retryDownload(() => fetchFunction(offset, limit, filters, cursor), {
		enabled: enabled && !ACCESS_V1_ENABLED,
		checkCancelled,
		onRetry: async (retryCount) => {
			await attemptContext?.pageEvent("retry", { retryCount });
			new Notice(t("notices.retryingDownload"), 2500);
		},
	});
}

async function fetchImportNotesBase(
	plugin: KeepSidianPlugin,
	fetchFunction: (
		offset: number,
		limit: number,
		filters?: SyncFilters,
		cursor?: string
	) => Promise<GoogleKeepImportResponse>,
	callbacks?: Pick<SyncCallbacks, "setTotalNotes" | "reportPlanProgress" | "attempt">,
	downloadScope?: DownloadScope,
	preparation?: Preparation,
	retryEnabled = true
): Promise<FetchImportNotesResult> {
	const attempt = callbacks?.attempt;
	const dateWindow = preparation
		? { filters: preparation.filters, checkpoint: preparation.completionDate }
		: resolveDownloadDateWindow(downloadScope, getLastSuccessfulSyncDate(plugin), attempt?.startedAt ?? Date.now());
	const syncFilters = dateWindow.filters;
	const completionDate = dateWindow.checkpoint;
	await attempt?.transition("fetch");
	let offset = preparation?.offset ?? 0;
	let pageOrdinal = preparation?.page ?? 1;
	const limit = FETCH_NOTES_PAGE_LIMIT;
	let cursor: string | undefined = preparation?.cursor;
	let usingCursorPagination = preparation?.usingCursor ?? false;
	let hasReportedTotal = false;
	const fetchedNotes: PreNormalizedNote[] = preparation?.notes ?? [];
	let expectedTotal = preparation?.total;
	const seenCursors = preparation?.seenCursors ?? new Set<string>();
	attempt?.setCutoff(syncFilters?.changed_gt);
	while (true) {
		throwIfSyncCancelled(plugin);
		if (attempt?.finished) throw new SyncCancellationError();
		await attempt?.pageEvent("page-start", {
			pageOrdinal,
			paginationMode: usingCursorPagination ? "cursor" : "offset",
			offset,
			requestedLimit: limit,
			fetchedCount: fetchedNotes.length,
			retryCount: 0,
		});
		const response = await fetchImportPageWithRetry(
			fetchFunction,
			offset,
			limit,
			syncFilters,
			cursor,
			attempt,
			() => {
				throwIfSyncCancelled(plugin);
				if (attempt?.finished) throw new SyncCancellationError();
			},
			retryEnabled
		);
		if (response.total_notes !== undefined) {
			if (
				!Number.isInteger(response.total_notes) ||
				response.total_notes < 0 ||
				(expectedTotal !== undefined && response.total_notes !== expectedTotal)
			) {
				throw new ParseError("Download snapshot total is inconsistent. Start sync again. No notes were imported.");
			}
			expectedTotal = response.total_notes;
			if (preparation) preparation.total = expectedTotal;
		}
		if (response.next_cursor && (!response.notes.length || seenCursors.has(response.next_cursor))) {
			throw new ParseError("Download snapshot did not advance. Start sync again. No notes were imported.");
		}
		if (expectedTotal !== undefined && callbacks?.setTotalNotes && !hasReportedTotal) {
			try {
				callbacks.setTotalNotes(expectedTotal);
				hasReportedTotal = true;
			} catch {
				/* Progress presentation must not interrupt the download. */
			}
		}
		if (!response.notes || response.notes.length === 0) break;
		const stableId = (note: PreNormalizedNote) =>
			note.id ?? /GoogleKeepUrl:\s*([^\s]+)/.exec(note.text ?? note.frontmatter ?? "")?.[1];
		const ids = new Set(fetchedNotes.map(stableId).filter(Boolean));
		for (const note of response.notes) {
			const id = stableId(note);
			if (id && ids.has(id)) continue;
			if (id) ids.add(id);
			fetchedNotes.push(note);
		}
		if (
			expectedTotal !== undefined &&
			(fetchedNotes.length > expectedTotal || (response.next_cursor && fetchedNotes.length >= expectedTotal))
		) {
			throw new ParseError("Download snapshot exceeds its total. Start sync again. No notes were imported.");
		}
		await attempt?.pageEvent("page-fetched", { fetchedCount: fetchedNotes.length, total: expectedTotal });
		if (preparation && JSON.stringify(fetchedNotes).length * 2 > 16 * 1024 * 1024)
			throw new Error("Preparation storage limit reached. Select a narrower date range.");
		callbacks?.reportPlanProgress?.(fetchedNotes.length, expectedTotal);
		if (response.next_cursor) {
			seenCursors.add(response.next_cursor);
			cursor = response.next_cursor;
			usingCursorPagination = true;
		} else if (usingCursorPagination || fetchedNotes.length === expectedTotal) {
			break;
		} else {
			offset += limit;
		}
		pageOrdinal += 1;
		if (preparation) preparation.lastActive = Date.now();
		if (preparation)
			Object.assign(preparation, { offset, cursor, page: pageOrdinal, usingCursor: usingCursorPagination });
	}
	if (expectedTotal !== undefined && fetchedNotes.length !== expectedTotal) {
		throw new ParseError("Download snapshot is incomplete. Start sync again. No notes were imported.");
	}
	const failedSuggestions = fetchedNotes.filter((note) => note.processing_warnings?.length).length;
	if (failedSuggestions) {
		new Notice(
			t("notices.aiFailed",{count:failedSuggestions}),
			10_000
		);
		await logSync(plugin, `AI suggestions failed for ${failedSuggestions} notes; original content retained.`);
	}

	return { notes: fetchedNotes, completionDate };
}

function buildImportPlanEntry(
	plugin: KeepSidianPlugin,
	index: number,
	note: PreNormalizedNote,
	allowPerNoteSelection: boolean,
	selectionLockedReason?: string,
	existingKeepNoteIndex?: ExistingKeepNoteIndex,
	archivedStatus?: KeepArchivedStatus
): Promise<SyncPlanEntry> {
	return (async () => {
		const normalizedNote = normalizeNote(note);
		const noteTitle = normalizedNote.title || `Untitled ${index + 1}`;
		const resolvedNotePath = resolveNotePath(plugin.app, plugin.settings, normalizedNote);
		const noteFilePath =
			(await findExistingKeepNotePath(
				plugin.app,
				normalizedNote,
				resolvedNotePath,
				existingKeepNoteIndex,
				plugin.settings.saveLocation
			)) ?? resolvedNotePath;
		const duplicateAction = noteTitle
			? await handleDuplicateNotes(
					plugin.settings.saveLocation,
					normalizedNote,
					plugin.app,
					noteFilePath,
					existingKeepNoteIndex
				)
			: "skip";

		let action: SyncPlanEntry["action"] = "skipped-identical";
		let label = "Skipped: identical";
		let selectable = false;
		let detail: string | undefined;
		let downloadDetails: NonNullable<SyncPlanEntry["meta"]>["downloadDetails"] = [];

		switch (duplicateAction) {
			case "create":
				action = "create";
				label = "Create";
				selectable = true;
				break;
			case "overwrite":
				action = "overwrite";
				label = "Overwrite";
				selectable = true;
				break;
			case "merge": {
				const existingContent = await plugin.app.vault.adapter.read(noteFilePath);
				const [existingFrontmatter, existingBody] = extractFrontmatter(existingContent);
				const { hasConflict } = await resolveDownloadMerge(existingFrontmatter, existingBody, note);
				action = hasConflict ? "conflict-copy" : "merge";
				label = hasConflict ? "Conflict copy" : "Merge";
				selectable = true;
				detail = hasConflict
					? "Will create a conflict copy next to the existing note unless another merge action is chosen."
					: undefined;
				if (hasConflict) downloadDetails.push("conflict-copy");
				if (getArchivedNoteUpdate(note, existingContent, archivedStatus)) {
					detail = `${detail ? `${detail} ` : ""}Also marks the existing note as archived.`;
					downloadDetails.push("also-archive");
				}
				break;
			}
			case "skip":
			default:
				action = "skipped-identical";
				label = "Skipped: identical";
				selectable = false;
				if (isArchivedDownload(note, archivedStatus)) {
					const existingContent = await plugin.app.vault.adapter.read(noteFilePath);
					if (getArchivedNoteUpdate(note, existingContent, archivedStatus)) {
						// An existing-file update, but only its archive property is overwritten.
						action = "overwrite";
						label = "Archive";
						selectable = true;
						detail = "Marks the existing note as archived. Its body and other properties are preserved.";
						downloadDetails = ["archive-only"];
					}
				}
				break;
		}

		if (duplicateAction === "skip" && note.tags?.length) {
			const content = await plugin.app.vault.adapter.read(noteFilePath);
			if (getSuggestedTagUpdate(note, content)) {
				action = "overwrite";
				label = "Add tags";
				selectable = true;
				detail = "Adds suggested tags while preserving your existing content and tags.";
				downloadDetails = ["add-tags"];
			}
		}
		if (note.processing_warnings?.length) {
			detail = `${detail ? `${detail} ` : ""}AI suggestions failed; original content retained.`;
			downloadDetails.push("suggestions-failed");
		}
		if (note.enrichment_pending && duplicateAction === "skip") {
			action = "overwrite"; label = "Update suggestions"; selectable = true;
			detail = "Applies available suggestions while preserving your manual edits.";
			downloadDetails = ["update-suggestions"];
		}
		if (note.enrichment_pending) detail = `${detail ? `${detail} ` : ""}New AI suggestions are requested only for selected notes.`;
		if (note.enrichment_pending) downloadDetails.push("request-suggestions");
        if (note.enrichment_uncertain) detail = `${detail ?? ""} ${t("download.recover-suggestions")}`;
		if (note.enrichment_legacy_held) detail = `${detail ? `${detail} ` : ""}Previously imported titles and tags are kept. New AI tags require the choice in Customize sync.`;
		if (note.enrichment_legacy_held) downloadDetails.push("legacy-tags");

		return {
			id: `import:${index}:${normalizePathSafe(noteFilePath)}`,
			mode: "import",
			stage: "import",
			title: noteTitle,
			path: normalizePathSafe(noteFilePath),
			action,
			label,
			selectable,
			selected: selectable,
			selectionLocked: selectable && !allowPerNoteSelection,
			selectionLockedReason: selectable && !allowPerNoteSelection ? selectionLockedReason : undefined,
			meta: detail ? { detail, downloadDetails } : undefined,
		};
	})();
}

export async function buildImportSyncPlan(
	plugin: KeepSidianPlugin,
	options?: NoteImportOptions,
	allowPerNoteSelection = true,
	selectionLockedReason?: string,
	callbacks?: Pick<SyncCallbacks, "setTotalNotes" | "reportPlanProgress" | "attempt">,
	downloadScope?: DownloadScope
): Promise<BuiltImportSyncPlan> {
	// Reserve before asynchronous capability discovery, including the first preparation.
	if (preparingPlugins.has(plugin)) throw new Error("A download preparation is already running.");
	preparingPlugins.add(plugin);
	try {
		return await buildImportSyncPlanBase(
			plugin,
			options,
			allowPerNoteSelection,
			selectionLockedReason,
			callbacks,
			downloadScope
		);
	} finally {
		preparingPlugins.delete(plugin);
	}
}

async function buildImportSyncPlanBase(
	plugin: KeepSidianPlugin,
	options: NoteImportOptions | undefined,
	allowPerNoteSelection: boolean,
	selectionLockedReason: string | undefined,
	callbacks: Pick<SyncCallbacks, "setTotalNotes" | "reportPlanProgress" | "attempt"> | undefined,
	downloadScope: DownloadScope | undefined
): Promise<BuiltImportSyncPlan> {
	const startedAt = callbacks?.attempt?.startedAt ?? Date.now();
	const { email, token } = plugin.settings;
	const supporterKey = plugin.settings.supporterKeyConfigured ? (plugin.settings.supporterKey ?? "") : undefined;
	const archivedStatus = options?.archivedStatus ?? "active-only";
	const identity = JSON.stringify([
		email,
		token,
		supporterKey,
		KEEPSIDIAN_SERVER_URL,
		options,
		downloadScope,
		callbacks?.attempt?.mode,
	]);
	let preparation = preparations.get(plugin);
	if (preparation?.active) throw new Error("A download preparation is already running.");
	if (
		preparation &&
		(preparation.identity !== identity ||
			Date.now() - preparation.lastActive >= 14 * 60_000 ||
			Date.now() - preparation.created >= 2 * 60 * 60_000 ||
			preparation.legacyTagConsent !== options?.legacyTagConsent)
	) {
		preparations.delete(plugin);
		preparation = undefined;
		new Notice(t("notices.restart"));
	}
	if (!preparation) {
		const requestedFeatureFlags =
			options === undefined
				? undefined
				: resolveFeatureFlags(plugin, options);
		const dateWindow = resolveDownloadDateWindow(downloadScope, getLastSuccessfulSyncDate(plugin), startedAt);
		// Free GET preparation is already replay-safe and needs no premium probe.
		const epoch = options === undefined ? undefined : await getReplayEpoch(email, token);
		preparation = {
			identity,
			featureFlags: requestedFeatureFlags,
			legacyTagConsent: options?.legacyTagConsent,
			created: Date.now(),
			lastActive: Date.now(),
			operationId: epoch ? `${epoch}:${Date.now()}:${Math.random().toString(36).slice(2)}` : undefined,
			originalAttemptId: callbacks?.attempt?.id,
			notes: [],
			offset: 0,
			page: 1,
			usingCursor: false,
			seenCursors: new Set(),
			filters: dateWindow.filters,
			completionDate: dateWindow.checkpoint,
			active: false,
		};
		preparations.set(plugin, preparation);
	} else {
		callbacks?.attempt?.setResumedFrom(preparation.originalAttemptId);
		new Notice(
			t("notices.resume",{count:preparation.notes.length})
		);
	}
	preparation.active = true;
	const featureFlags = preparation.featureFlags;
	const readRetry = {
		checkCancelled: () => {
            plugin.throwIfSyncCancelled();
            if (callbacks?.attempt?.finished) throw new SyncCancellationError();
        },
        onRetry: async (retryCount: number) => { await callbacks?.attempt?.pageEvent("retry", {retryCount}); }
    };
	const fetchFunction =
		featureFlags !== undefined
			? (offset: number, limit: number, filters?: SyncFilters, cursor?: string) =>
					apiFetchNotesWithPremium(
						email,
						token,
						fetchFirstFlags(featureFlags),
						offset,
						limit,
						filters,
						cursor,
						supporterKey,
						preparation.operationId, false, readRetry
					)
			: (offset: number, limit: number, filters?: SyncFilters, cursor?: string) =>
					apiFetchNotes(email, token, offset, limit, filters, cursor, preparation.operationId, readRetry);
	let fetched: FetchImportNotesResult;
	try {
        for (;;) {
            try {
                fetched = await fetchImportNotesBase(plugin, fetchFunction, callbacks, downloadScope, preparation, options === undefined || !!preparation.operationId);
                break;
            } catch (error) {
                if (!(error instanceof NetworkError) || error.status !== 410 || error.code !== "sync_session_expired" || preparation.restarts) throw error;
                plugin.throwIfSyncCancelled();
                const epoch = featureFlags === undefined ? undefined : await getReplayEpoch(email, token);
                Object.assign(preparation, { restarts: 1, notes: [], offset: 0, page: 1, cursor: undefined, total: undefined, usingCursor: false, seenCursors: new Set<string>(), operationId: epoch ? `${epoch}:${Date.now()}:${Math.random().toString(36).slice(2)}` : undefined });
                await callbacks?.attempt?.pageEvent("retry", {retryCount: 1});
                new Notice(t("notices.downloadSessionExpired"));
            }
        }
		preparations.delete(plugin);
	} catch (error) {
		if (isTransientDownloadError(error) && (options === undefined || !!preparation.operationId)) {
			throw new RecoverablePreparationError(error);
		}
		preparations.delete(plugin);
		if (error instanceof NetworkError && error.code === "sync_session_expired")
			new Notice(
				t("sync.restartRange")
			);
		throw error;
	} finally {
		preparation.active = false;
		preparation.lastActive = Date.now();
		const retained = preparation;
		window.setTimeout(() => {
			if (preparations.get(plugin) === retained && !retained.active && Date.now() - retained.lastActive >= 14 * 60_000)
				preparations.delete(plugin);
		}, 14 * 60_000);
		if (Date.now() - preparation.lastActive >= 14 * 60_000 || Date.now() - preparation.created >= 2 * 60 * 60_000)
			preparations.delete(plugin);
	}
	await callbacks?.attempt?.transition("plan");
	if (featureFlags) fetched.notes = await enrichImportNotes(plugin,
		fetched.notes.map((note) => ({ ...note, enrichment_legacy_consent: preparation.legacyTagConsent })),
		featureFlags, undefined, undefined, false);
	const existingKeepNoteIndex = await buildExistingKeepNoteIndex(plugin.app, plugin.settings.saveLocation);
	const entries = await Promise.all(
		fetched.notes.map((note, index) =>
			buildImportPlanEntry(
				plugin,
				index,
				note,
				allowPerNoteSelection,
				selectionLockedReason,
				existingKeepNoteIndex,
				archivedStatus
			)
		)
	);
	const actionableEntries = entries.filter((entry) => entry.selectable);
	const counts = entries.reduce<Record<string, number>>((acc, entry) => {
		acc[entry.label] = (acc[entry.label] ?? 0) + 1;
		return acc;
	}, {});

	return {
		archivedStatus,
		plan: {
			id: `import-plan:${Date.now()}`,
			mode: "import",
			stage: "import",
			generatedAt: Date.now(),
			title: "Review download changes",
			entries,
			counts,
			selectedCount: actionableEntries.length,
			actionableCount: actionableEntries.length,
		},
		notes: fetched.notes,
		noteEntryIds: entries.map((entry) => entry.id),
		completionDate: fetched.completionDate,
	};
}

export async function importSelectedGoogleKeepNotes(
	plugin: KeepSidianPlugin,
	notes: PreNormalizedNote[],
	callbacks?: SyncCallbacks,
	completionDate?: string,
	noteEntryIds?: string[]
): Promise<number> {
	const requested = notes.find((note) => note.enrichment_requested)?.enrichment_requested;
	if (requested) notes = await enrichImportNotes(plugin, notes, requested);
	const enrichmentWarnings = notes.filter((note) => note.processing_warnings?.length).length;
	for (let index = 0; index < enrichmentWarnings; index++) callbacks?.onEnrichmentWarning?.();
	if (enrichmentWarnings)
		await logSync(plugin, `AI suggestions unavailable for ${enrichmentWarnings} notes; available content retained. Review these notes before requesting AI again.`);
	await processAndSaveNotes(plugin, notes, callbacks, noteEntryIds);
	throwIfSyncCancelled(plugin);
	if (completionDate) {
		if (callbacks?.deferCheckpoint) callbacks.deferCheckpoint(completionDate);
		else await commitLastSuccessfulSyncDate(plugin, completionDate);
	}
	if (enrichmentWarnings)
		new Notice(t("notices.aiImported",{count:enrichmentWarnings}), 10_000);
	else new Notice(t("notices.downloadComplete"));
	return notes.length;
}

async function importGoogleKeepNotesBase(
	plugin: KeepSidianPlugin,
	fetchFunction: (
		offset: number,
		limit: number,
		filters?: SyncFilters,
		cursor?: string
	) => Promise<GoogleKeepImportResponse>,
	callbacks?: SyncCallbacks,
	downloadScope?: DownloadScope,
	retryEnabled = true
): Promise<number> {
	try {
		const fetched = await fetchImportNotesBase(
			plugin,
			fetchFunction,
			callbacks,
			downloadScope,
			undefined,
			retryEnabled
		);
		await callbacks?.attempt?.transition("execution");
		const imported = await importSelectedGoogleKeepNotes(plugin, fetched.notes, callbacks, fetched.completionDate);
		return imported;
	} catch (error) {
		new Notice(t("notices.downloadFailed"));
		throw error;
	}
}

export async function importGoogleKeepNotes(
	plugin: KeepSidianPlugin,
	callbacks?: SyncCallbacks,
	downloadScope?: DownloadScope
): Promise<number> {
	const { email, token } = plugin.settings;
	return await importGoogleKeepNotesBase(
		plugin,
		(offset, limit, filters, cursor) => apiFetchNotes(email, token, offset, limit, filters, cursor),
		{ ...callbacks, archivedStatus: "active-only" },
		downloadScope
	);
}

export async function importGoogleKeepNotesWithOptions(
	plugin: KeepSidianPlugin,
	options: NoteImportOptions,
	callbacks?: SyncCallbacks,
	downloadScope?: DownloadScope
): Promise<number> {
	const featureFlags = resolveFeatureFlags(plugin, options);
	const { email, token } = plugin.settings;
	const supporterKey = plugin.settings.supporterKeyConfigured ? (plugin.settings.supporterKey ?? "") : undefined;
	return await importGoogleKeepNotesBase(
		plugin,
		async (offset, limit, filters, cursor) => {
			const response = await apiFetchNotesWithPremium(email, token, fetchFirstFlags(featureFlags), offset, limit, filters, cursor, supporterKey);
			return { ...response, notes: response.notes.map((note) => ({ ...note, enrichment_requested: featureFlags,
				enrichment_legacy_consent: options.legacyTagConsent })) };
		},
		{ ...callbacks, archivedStatus: options.archivedStatus ?? "active-only" },
		downloadScope,
		false
	);
}

function resolveFeatureFlags(plugin: KeepSidianPlugin, options: NoteImportOptions): PremiumFeatureFlags {
	if (!options.suggestTags || !options.limitToExistingTags) return convertOptionsToFeatureFlags(options);

	// The opt-in vocabulary is vault-wide. Obsidian's aggregate index is not
	// declared on every MetadataCache version, so check it before using it.
	const cache: MetadataCache & { getTags?: () => unknown } = plugin.app.metadataCache;
	const unavailable = new Error("The vault tag index is unavailable. Retry after indexing or turn off tag suggestions.");
	if (typeof cache?.getTags !== "function") throw unavailable;
	const counts = cache.getTags();
	if (!counts || typeof counts !== "object" || Object.prototype.toString.call(counts) !== "[object Object]") throw unavailable;
	const tags = new Set<string>();
	for (const [key, count] of Object.entries(counts)) {
		const tag = key.replace(/^#/, "");
		if (!tag || typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) throw unavailable;
		if (count > 0) tags.add(tag);
	}
	return convertOptionsToFeatureFlags(options, [...tags].sort());
}

export function convertOptionsToFeatureFlags(options: NoteImportOptions, existingTags?: string[]): PremiumFeatureFlags {
	const featureFlags: PremiumFeatureFlags = {};

	if (options.includeNotesTerms && options.includeNotesTerms.length > 0) {
		featureFlags.filter_notes = {
			terms: [...options.includeNotesTerms],
		};
	}

	if (options.excludeNotesTerms && options.excludeNotesTerms.length > 0) {
		featureFlags.skip_notes = {
			terms: [...options.excludeNotesTerms],
		};
	}

	const keepStateFilter: NonNullable<PremiumFeatureFlags["keep_state_filter"]> = {};
	if (options.includeColors && options.includeColors.length > 0) {
		keepStateFilter.colors = [...options.includeColors];
	}
	if (options.pinnedStatus && options.pinnedStatus !== "all") {
		keepStateFilter.pinned = options.pinnedStatus;
	}
	if (options.archivedStatus && options.archivedStatus !== "active-only") {
		keepStateFilter.archived = options.archivedStatus;
	}
	if (Object.keys(keepStateFilter).length > 0) {
		featureFlags.keep_state_filter = keepStateFilter;
	}

	if (options.updateTitle) {
		featureFlags.suggest_title = {};
	}

	if (options.suggestTags) {
		featureFlags.suggest_tags = {
			max_tags: options.maxTags || 5,
			restrict_tags: options.limitToExistingTags ? (existingTags ?? true) : false,
			prefix: options.tagPrefix || "auto-",
		};
	}

	return featureFlags;
}

export async function processAndSaveNotes(
	plugin: KeepSidianPlugin,
	notes: PreNormalizedNote[],
	callbacks?: SyncCallbacks,
	noteEntryIds?: string[]
) {
	throwIfSyncCancelled(plugin);
	const batchStartedAt = getNowMs();
	// Admission must hold uncertain identities before the migration can write any note.
	const existingIndexStartedAt = getNowMs();
	const existingKeepNoteIndex = await buildExistingKeepNoteIndex(plugin.app, plugin.settings.saveLocation);
	throwIfSyncCancelled(plugin);
	await appendPerfTrace(plugin, "save-batch-index-built", {
		durationMs: getNowMs() - existingIndexStartedAt,
		existingPaths: existingKeepNoteIndex.existingPaths.size,
		indexedKeepUrls: existingKeepNoteIndex.pathByKeepUrl.size,
	});
	const frontmatterFixStartedAt = getNowMs();
	await ensurePascalCaseFrontmatter(plugin);
	await appendPerfTrace(plugin, "save-batch-frontmatter-fix-complete", {
		durationMs: getNowMs() - frontmatterFixStartedAt,
	});
	const ensuredFolders = new Map<string, Promise<void>>();
	const noteLocks = new Map<string, Promise<void>>();
	const batchMetrics: SaveBatchMetrics = {
		processed: 0,
		totalDurationMs: 0,
		ensureParentFolderDurationMs: 0,
		writeNoteDurationMs: 0,
		attachmentDurationMs: 0,
		duplicateDecisionDurationMs: 0,
		logDurationMs: 0,
	};

	const ensureFolderCached = async (path: string): Promise<void> => {
		const existing = ensuredFolders.get(path);
		if (existing) {
			await existing;
			return;
		}

		const pending = ensureFolder(plugin.app, path).catch((error: unknown) => {
			ensuredFolders.delete(path);
			throw error;
		});
		ensuredFolders.set(path, pending);
		await pending;
	};

	try {
		let nextIndex = 0;
		let fatalError: unknown = null;
		const workerCount = Math.min(NOTE_SAVE_CONCURRENCY, Math.max(notes.length, 1));
		await appendPerfTrace(plugin, "save-batch-start", {
			noteCount: notes.length,
			workerCount,
		});

		const worker = async (): Promise<void> => {
			while (true) {
				if (fatalError) {
					return;
				}
				throwIfSyncCancelled(plugin);

				const index = nextIndex;
				nextIndex += 1;
				if (index >= notes.length) {
					return;
				}

				const note = notes[index];
				const normalizedNote = normalizeNote(note);
				const noteFolder = resolveNoteFolder(plugin.app, plugin.settings, normalizedNote);
				const folderEnsureStartedAt = getNowMs();
				await ensureFolderCached(noteFolder);
				await ensureFolderCached(mediaFolderPath(noteFolder));
				throwIfSyncCancelled(plugin);
				const folderEnsureDurationMs = getNowMs() - folderEnsureStartedAt;
				const entryId = noteEntryIds?.[index];
				const saveKey = normalizePathSafe(resolveNotePath(plugin.app, plugin.settings, normalizedNote));

				try {
					const metrics = await withKeyedLock(noteLocks, saveKey, async () =>
						processAndSaveNote(
							plugin,
							note,
							plugin.settings.saveLocation,
							normalizedNote,
							existingKeepNoteIndex,
							async (filePath: string) => {
								const parent = dirnameSafe(filePath);
								if (!parent) {
									return;
								}
								await ensureFolderCached(parent);
							},
							async (folderPath: string) => {
								await ensureFolderCached(folderPath);
							},
							(warning: SyncAttachmentWarning) => callbacks?.onAttachmentWarning?.(warning),
							callbacks?.attempt,
							callbacks?.archivedStatus,
							callbacks?.mergeAction,
							callbacks?.onMergeConflict
						)
					);
					batchMetrics.processed += 1;
					batchMetrics.totalDurationMs += metrics.totalDurationMs;
					batchMetrics.ensureParentFolderDurationMs += metrics.ensureParentFolderDurationMs;
					batchMetrics.writeNoteDurationMs += metrics.writeNoteDurationMs;
					batchMetrics.attachmentDurationMs += metrics.attachmentDurationMs;
					batchMetrics.duplicateDecisionDurationMs += metrics.duplicateDecisionDurationMs;
					batchMetrics.logDurationMs += metrics.logDurationMs;

					if (metrics.totalDurationMs >= NOTE_PERF_SLOW_THRESHOLD_MS) {
						logInfoIfNotTest(
							`[KeepSidian perf] action=${metrics.action} total=${formatDurationMs(metrics.totalDurationMs)} duplicate=${formatDurationMs(metrics.duplicateDecisionDurationMs)} ensure_parent=${formatDurationMs(metrics.ensureParentFolderDurationMs)} write=${formatDurationMs(metrics.writeNoteDurationMs)} attachments=${formatDurationMs(metrics.attachmentDurationMs)}`
						);
					}
					await appendPerfTrace(plugin, "note-save-complete", {
						noteOrdinal: index + 1,
						action: metrics.action,
						totalDurationMs: metrics.totalDurationMs,
						folderEnsureDurationMs,
						resolveExistingPathDurationMs: metrics.resolveExistingPathDurationMs,
						existsCheckDurationMs: metrics.existsCheckDurationMs,
						duplicateDecisionDurationMs: metrics.duplicateDecisionDurationMs,
						readExistingDurationMs: metrics.readExistingDurationMs,
						ensureParentFolderDurationMs: metrics.ensureParentFolderDurationMs,
						writeNoteDurationMs: metrics.writeNoteDurationMs,
						attachmentDurationMs: metrics.attachmentDurationMs,
						attachmentFetchDurationMs: metrics.attachmentFetchDurationMs,
						attachmentCompareDurationMs: metrics.attachmentCompareDurationMs,
						attachmentWriteDurationMs: metrics.attachmentWriteDurationMs,
						logDurationMs: metrics.logDurationMs,
						unaccountedDurationMs:
							metrics.totalDurationMs -
							(folderEnsureDurationMs +
								metrics.resolveExistingPathDurationMs +
								metrics.existsCheckDurationMs +
								metrics.duplicateDecisionDurationMs +
								metrics.readExistingDurationMs +
								metrics.ensureParentFolderDurationMs +
								metrics.writeNoteDurationMs +
								metrics.attachmentDurationMs +
								metrics.logDurationMs),
					});
					if (batchMetrics.processed % NOTE_PERF_LOG_INTERVAL === 0) {
						logPerformanceSummary("import-progress", batchMetrics);
					}

					callbacks?.reportProgress?.();
					if (entryId) {
						if (metrics.notePath) callbacks?.onEntrySaved?.(entryId, metrics.notePath);
						if (callbacks?.mergeAction) callbacks.onEntrySettled?.(entryId, true, SAVE_PLAN_ACTIONS[metrics.action]);
						else callbacks?.onEntrySettled?.(entryId, true);
					}
				} catch (error: unknown) {
					await appendPerfTrace(plugin, "note-save-failed", {
						noteOrdinal: index + 1,
						...safeSyncError(error),
					});
					if (!fatalError) {
						fatalError = error;
					}
					if (entryId) {
						callbacks?.onEntrySettled?.(entryId, false);
					}
					return;
				}
			}
		};

		await Promise.all(Array.from({ length: workerCount }, () => worker()));
		logPerformanceSummary("import-complete", batchMetrics);
		await appendPerfTrace(plugin, "save-batch-workers-complete", {
			processed: batchMetrics.processed,
			totalDurationMs: getNowMs() - batchStartedAt,
			averageTotalDurationMs: batchMetrics.processed > 0 ? batchMetrics.totalDurationMs / batchMetrics.processed : 0,
		});
		if (fatalError) {
			throw fatalError instanceof Error ? fatalError : new Error("KeepSidian sync failed");
		}
	} finally {
		const flushStartedAt = getNowMs();
		await flushLogSync(plugin, { batchKey: NOTE_LOG_BATCH_KEY });
		await appendPerfTrace(plugin, "save-batch-log-flush-complete", {
			durationMs: getNowMs() - flushStartedAt,
			totalDurationMs: getNowMs() - batchStartedAt,
		});
	}
}

export async function processAndSaveNote(
	plugin: KeepSidianPlugin,
	note: PreNormalizedNote,
	saveLocation: string,
	preNormalizedNote?: ReturnType<typeof normalizeNote>,
	existingKeepNoteIndex?: ExistingKeepNoteIndex,
	ensureParentFolderForPath: (filePath: string) => Promise<void> = async (filePath: string) =>
		await ensureParentFolderForFile(plugin.app, filePath),
	ensureFolderForPath: (folderPath: string) => Promise<void> = async (folderPath: string) =>
		await ensureFolder(plugin.app, folderPath),
	onAttachmentWarning?: (warning: SyncAttachmentWarning) => void,
	attempt?: SyncAttempt,
	archivedStatus?: KeepArchivedStatus,
	mergeAction?: MergeAction,
	onMergeConflict?: (notePath: string) => void
): Promise<NoteSaveMetrics> {
	const metrics: NoteSaveMetrics = {
		action: "created",
		totalDurationMs: 0,
		resolveExistingPathDurationMs: 0,
		existsCheckDurationMs: 0,
		duplicateDecisionDurationMs: 0,
		readExistingDurationMs: 0,
		ensureParentFolderDurationMs: 0,
		writeNoteDurationMs: 0,
		attachmentDurationMs: 0,
		attachmentFetchDurationMs: 0,
		attachmentCompareDurationMs: 0,
		attachmentWriteDurationMs: 0,
		logDurationMs: 0,
	};
	const startedAt = getNowMs();
	const normalizedNote = preNormalizedNote ?? normalizeNote(note);
	const noteTitle = normalizedNote.title || "Untitled KeepSidian Note";
	await assertDownloadIdentityPresentOrUntracked(plugin, note);
	const resolvedNotePath = resolveNotePath(plugin.app, plugin.settings, normalizedNote);
	const resolveExistingPathStartedAt = getNowMs();
	let noteFilePath =
		(await findExistingKeepNotePath(
			plugin.app,
			normalizedNote,
			resolvedNotePath,
			existingKeepNoteIndex,
			saveLocation
		)) ?? resolvedNotePath;
	metrics.resolveExistingPathDurationMs = getNowMs() - resolveExistingPathStartedAt;
	metrics.notePath = normalizePathSafe(noteFilePath);
	const noteLink = `[${noteTitle}](${normalizePathSafe(noteFilePath)})`;
	const noteFolder = dirnameSafe(noteFilePath);
	let retainedImageNames: string[] = [];
	let receiptComplete = true;

	let decisionSource: string | undefined;
	let expectedMarkdown: string | undefined;
	let acknowledgedMedia: MediaBaseline | undefined;
	let preserveLocalMedia = false;
	let conflictReservation: Awaited<ReturnType<typeof reserveConflictPath>> | undefined;
	const writeKnownContent = async (path: string, content: string, expected?: string): Promise<void> => {
		assertRelativePath(path);
		if (expected !== undefined) assertKeepNoteIdentity(normalizedNote, expected);
		let [frontmatter, body, properties] = extractFrontmatter(content);
		if (typeof properties.KeepSidianSourceFileName === "string" && properties.KeepSidianSourceFileName.normalize("NFC") === path.split("/").pop()?.normalize("NFC") && typeof properties.KeepSidianSourceTitle === "string") {
			frontmatter = frontmatter.replace(/^KeepSidianSourceTitle:[^\r\n]*/m, () => `KeepSidianSourceTitle: ${JSON.stringify(note.title)}`);
		}
		const input = wrapMarkdown(withRemoteRevision(frontmatter, note.remote_revision), body);
		const finalize = (value: string) => stampLocalBaseline(plugin.app.vault.adapter, path, value, acknowledgedMedia);
		const stamped = note.local_enrichment ? await getEnrichmentLedger(plugin).stage(note, path, expected, input, finalize) : await finalize(input);
		await withPathLock(plugin.app.vault.adapter, path, async () => {
			if (expected !== undefined && (await plugin.app.vault.adapter.read(path) ?? "") !== expected) throw new Error("A local note changed during download. Local edits were preserved.");
			if (expected === undefined && await equivalentPath(plugin.app.vault.adapter, path)) throw new Error("A local file appeared at the download destination. It was preserved.");
			if (expected === undefined || stamped !== expected) await plugin.app.vault.adapter.write(path, stamped);
		});
		if (note.local_enrichment && !path.includes(CONFLICT_FILE_SUFFIX)) {
			await getEnrichmentLedger(plugin).finish(note);
			note.local_enrichment.observedLocalPath = path;
			note.local_enrichment.observedLocalHash = await localEnrichmentSnapshot(path, stamped);
		}
		expectedMarkdown = stamped;
	};
	const writeMetadata = async (path: string, content: string, expected: string, options: { ctime: number; mtime: number }): Promise<void> => {
		assertKeepNoteIdentity(normalizedNote, expected);
		const known = storedLocalBaseline(expected);
		let media: MediaBaseline | undefined;
		try { media = await captureLocalMedia(plugin.app.vault.adapter, path, expected); } catch { /* Cannot acknowledge unknown media. */ }
		const unchanged = known !== undefined && media !== undefined && await isLocalStateUnchanged(plugin.app.vault.adapter, path, expected, media);
		const finalize = async (value: string) => unchanged ? await stampLocalBaseline(plugin.app.vault.adapter, path, value, media) : value;
		const updated = note.local_enrichment ? await getEnrichmentLedger(plugin).stage(note, path, expected, content, finalize) : await finalize(content);
		if ((await plugin.app.vault.adapter.read(path) ?? "") !== expected) throw new Error("A local note changed during metadata update. Local edits were preserved.");
		if (updated !== expected) await plugin.app.vault.adapter.write(path, updated, options);
		if (note.local_enrichment && !path.includes(CONFLICT_FILE_SUFFIX)) {
			await getEnrichmentLedger(plugin).finish(note);
			note.local_enrichment.observedLocalPath = path;
			note.local_enrichment.observedLocalHash = await localEnrichmentSnapshot(path, updated);
		}
		if (unchanged) expectedMarkdown = updated;
	};

	const lastSyncedDate = new Date().toISOString();
	const ensureParentFolder = async (filePath: string): Promise<void> => {
		metrics.ensureParentFolderDurationMs += await measureAsyncDuration(async () => {
			await ensureParentFolderForPath(filePath);
		});
	};
	const ensureFolderPath = async (folderPath: string): Promise<void> => {
		metrics.ensureParentFolderDurationMs += await measureAsyncDuration(async () => {
			await ensureFolderForPath(folderPath);
		});
	};
	const logNote = async (message: string): Promise<void> => {
		metrics.logDurationMs += await measureAsyncDuration(async () => {
			await logSync(
				plugin,
				attempt ? `Note ${metrics.action} (attempt ${attempt.id}).` : message,
				NOTE_LOG_BATCH_OPTIONS
			);
		});
	};
	const markExistingNoteArchived = async (filePath: string, content?: string): Promise<boolean> => {
		if (preserveLocalMedia && mergeAction !== "overwrite-all") return false;
		if (!isArchivedDownload(note, archivedStatus)) return false;
		const readStartedAt = getNowMs();
		const existingContent = content ?? (await plugin.app.vault.adapter.read(filePath));
		metrics.readExistingDurationMs += getNowMs() - readStartedAt;
		const updatedContent = getArchivedNoteUpdate(note, existingContent, archivedStatus);
		if (updatedContent === undefined) return false;
		// Archive bookkeeping must not manufacture a local body edit or hide an existing one.
		const stat = await plugin.app.vault.adapter.stat(filePath);
		if (!stat || !Number.isFinite(stat.mtime)) {
			throw new Error("Cannot preserve the note modification time while marking it archived.");
		}
		throwIfSyncCancelled(plugin);
		const writeStartedAt = getNowMs();
		await writeMetadata(filePath, updatedContent, existingContent, { ctime: stat.ctime, mtime: stat.mtime });
		metrics.writeNoteDurationMs += getNowMs() - writeStartedAt;
		return true;
	};

	try {
		throwIfSyncCancelled(plugin);
		const duplicateDecisionStartedAt = getNowMs();
		const duplicateNotesAction =
			existingKeepNoteIndex &&
			noteFilePath === resolvedNotePath &&
			!existingKeepNoteIndex.existingPaths.has(noteFilePath)
				? "create"
				: await handleDuplicateNotes(saveLocation, normalizedNote, plugin.app, noteFilePath, existingKeepNoteIndex, (content) => { decisionSource = content; });
		metrics.duplicateDecisionDurationMs = getNowMs() - duplicateDecisionStartedAt;
		if (duplicateNotesAction !== "create") {
			const original = (await plugin.app.vault.adapter.read(noteFilePath)) ?? "";
			if (decisionSource !== undefined && original !== decisionSource) throw new Error("A local note changed after download comparison. Local edits were preserved.");
			const baseline = storedLocalBaseline(original);
			try { acknowledgedMedia = await captureLocalMedia(plugin.app.vault.adapter, noteFilePath, original); } catch { /* Unknown media cannot be acknowledged. */ }
			const unchanged = acknowledgedMedia ? await isLocalStateUnchanged(plugin.app.vault.adapter, noteFilePath, original, acknowledgedMedia) : false;
			preserveLocalMedia = Boolean(baseline && !unchanged);
			if (baseline && unchanged) expectedMarkdown = original;
		}

		// A known unsent local Keep-state edit remains local work. Only the
		// explicitly selected overwrite-all action replaces those properties.
		const incomingFrontmatter = getDownloadFrontmatter(note, archivedStatus);
		const newFrontmatter = preserveLocalMedia && mergeAction !== "overwrite-all" ? incomingFrontmatter.replace(/^GoogleKeep(?:Color|Pinned|Archived):[^\r\n]*(?:\r?\n|$)/gm, "").trim() : incomingFrontmatter;
		const newTextWithoutFrontmatter = normalizedNote.textWithoutFrontmatter;
		const baseline = duplicateNotesAction === "skip" ? undefined : await remoteBaseline(note);

		if (duplicateNotesAction === "skip") {
			const archived = await markExistingNoteArchived(noteFilePath);
			let tagged = false;
			if (note.tags?.length) {
				const content = await plugin.app.vault.adapter.read(noteFilePath);
				const updated = getSuggestedTagUpdate(note, content);
				if (updated) {
					const stat = await plugin.app.vault.adapter.stat(noteFilePath);
					if (!stat || !Number.isFinite(stat.mtime))
						throw new Error("Cannot preserve note modification time while adding tags.");
					throwIfSyncCancelled(plugin);
					await writeMetadata(noteFilePath, updated, content, { ctime: stat.ctime, mtime: stat.mtime });
					tagged = true;
				}
			}
			if (note.local_enrichment && !tagged) {
				const content = await plugin.app.vault.adapter.read(noteFilePath);
				const stat = await plugin.app.vault.adapter.stat(noteFilePath);
				if (!stat) throw new Error("Cannot preserve note modification time.");
				await writeMetadata(noteFilePath, content, content, { ctime: stat.ctime, mtime: stat.mtime });
			}
			// Enrichment metadata is an own write, not a downloaded body merge
			// that must be uploaded again in the two-way stage.
			metrics.action = archived ? "archived" : "skipped";
			if (tagged) await logNote(`${noteLink} - suggested tags updated`);
			await logNote(archived ? `${noteLink} - marked as archived` : `${noteLink} - identical (skipped)`);
		} else if (duplicateNotesAction === "create") {
			metrics.action = "created";
			const mdFrontmatter = withSyncState(
				buildFrontmatterWithSyncDate(newFrontmatter, lastSyncedDate),
				false,
				baseline
			);
			// The fallback is a local filename, not a request to rename the Keep note.
			const filename = noteFilePath.split("/").pop()!;
			let localFrontmatter = normalizedNote.title ? mdFrontmatter : `${mdFrontmatter}\nKeepSidianUntitledFileName: ${JSON.stringify(filename)}`;
			if (normalizedNote.title && filename !== `${note.title}.md`) localFrontmatter += `\nKeepSidianSourceTitle: ${JSON.stringify(note.title)}\nKeepSidianSourceFileName: ${JSON.stringify(filename)}`;
			const newMdContent = wrapMarkdown(localFrontmatter, newTextWithoutFrontmatter);
			await ensureParentFolder(noteFilePath);
			const writeStartedAt = getNowMs();
			await writeKnownContent(noteFilePath, newMdContent);
			metrics.writeNoteDurationMs += getNowMs() - writeStartedAt;
			if (existingKeepNoteIndex) {
				updateExistingKeepNoteIndex(existingKeepNoteIndex, noteFilePath, normalizedNote);
			}
			await logNote(`${noteLink} - new file created`);
		} else {
			const readStartedAt = getNowMs();
			const existingMarkdownFileContentRaw = await plugin.app.vault.adapter.read(noteFilePath);
			metrics.readExistingDurationMs += getNowMs() - readStartedAt;
			const existingMarkdownFileContent =
				typeof existingMarkdownFileContentRaw === "string" ? existingMarkdownFileContentRaw : "";
			if (decisionSource !== undefined && existingMarkdownFileContent !== decisionSource) throw new Error("A local note changed after download comparison. Local edits were preserved.");
			const [existingFrontmatter, existingTextWithoutFrontmatterRaw] = extractFrontmatter(existingMarkdownFileContent);
			let mdFrontmatter = withSyncState(
				buildFrontmatterWithSyncDate(
					mergeSuggestedTags(existingFrontmatter, note.tags),
					lastSyncedDate,
					newFrontmatter
				),
				hasPendingUpload(existingFrontmatter),
				baseline
			);

			if (duplicateNotesAction === "merge") {
				const originalNoteFilePath = noteFilePath;
				const decision = await resolveDownloadMerge(
					existingFrontmatter,
					existingTextWithoutFrontmatterRaw,
					note,
					mergeAction
				);
				if (decision.action === "skipped-conflict") {
					metrics.action = "skipped-conflict";
					onMergeConflict?.(normalizePathSafe(noteFilePath));
					await logNote(`${noteLink} - conflict skipped; original and attachments left unchanged`);
					// Do not stamp the original or process its attachments when skipping a conflict.
					return metrics;
				}
				if (decision.action === "conflict-copy") {
					metrics.action = "conflict";
					onMergeConflict?.(normalizePathSafe(noteFilePath));
					conflictReservation = await reserveConflictPath(plugin.app.vault.adapter, noteFilePath, lastSyncedDate);
					noteFilePath = conflictReservation.path;
					metrics.notePath = normalizePathSafe(noteFilePath);
					mdFrontmatter = withSyncState(mdFrontmatter, false, baseline);
				} else {
					metrics.action = decision.action === "overwrite" ? "overwritten" : "merged";
					// Persist pending state in the SAME write as the merged body. It
					// survives losing an in-memory plan, deselection and app restart.
					mdFrontmatter = withSyncState(
						mdFrontmatter,
						decision.action === "merge" || hasPendingUpload(existingFrontmatter) || (preserveLocalMedia && mergeAction !== "overwrite-all"),
						baseline
					);
				}
				if (decision.action === "merge" || decision.action === "conflict-copy") {
					retainedImageNames = Array.from(
						existingTextWithoutFrontmatterRaw.matchAll(/!\[\[media\/([^\]\n|]+)(?:\|[^\]]+)?\]\]/g),
						(match) => match[1]
					);
				}
				const mergedBody = retainedImageNames.length
					? withManagedImageEmbeds(decision.text, retainedImageNames)
					: decision.text;
				await ensureParentFolder(noteFilePath);
				const writeStartedAt = getNowMs();
				await writeKnownContent(noteFilePath, wrapMarkdown(mdFrontmatter, mergedBody), decision.action === "conflict-copy" ? undefined : existingMarkdownFileContent);
				metrics.writeNoteDurationMs += getNowMs() - writeStartedAt;
				if (existingKeepNoteIndex) {
					updateExistingKeepNoteIndex(existingKeepNoteIndex, noteFilePath, normalizedNote);
				}
				if (decision.action === "conflict-copy") {
					// Preserve the original body, pending upload, baseline, and modification time.
					await markExistingNoteArchived(originalNoteFilePath);
				}
				const resultLink = `[${noteTitle}](${normalizePathSafe(noteFilePath)})`;
				await logNote(
					decision.action === "conflict-copy"
						? `${resultLink} - conflict copy created`
						: decision.action === "overwrite"
							? `${resultLink} - overwritten`
							: `${resultLink} - merged (no conflict)`
				);
			} else {
				metrics.action = "overwritten";
				const mdContentWithSyncDate = wrapMarkdown(mdFrontmatter, newTextWithoutFrontmatter);
				await ensureParentFolder(noteFilePath);
				const writeStartedAt = getNowMs();
				await writeKnownContent(noteFilePath, mdContentWithSyncDate, existingMarkdownFileContent);
				metrics.writeNoteDurationMs += getNowMs() - writeStartedAt;
				if (existingKeepNoteIndex) {
					updateExistingKeepNoteIndex(existingKeepNoteIndex, noteFilePath, normalizedNote);
				}
				await logNote(`${noteLink} - overwritten`);
			}
		}

		if (normalizedNote.blob_urls && normalizedNote.blob_urls.length > 0) {
			throwIfSyncCancelled(plugin);
			if (noteFolder) {
				await ensureFolderPath(mediaFolderPath(noteFolder));
			}
			const {
				downloaded,
				skippedIdentical,
				totalDurationMs = 0,
				fetchDurationMs = 0,
				compareDurationMs = 0,
				writeDurationMs = 0,
				fileNames = [],
				mediaBaselines,
				failures = [],
			} = await processAttachments(
				plugin.app,
				normalizedNote.blob_urls,
				noteFolder || resolveNoteFolder(plugin.app, plugin.settings, normalizedNote),
				normalizedNote.blob_names,
				{
					email: plugin.settings.email,
					token: plugin.settings.token,
				},
				preserveLocalMedia,
                {checkCancelled: () => throwIfSyncCancelled(plugin), onRetry: async () => {}}
			);
			if (mediaBaselines) {
				const known = new Map(acknowledgedMedia ?? []);
				for (const [path, hash] of mediaBaselines) known.set(path, hash);
				acknowledgedMedia = [...known.entries()].sort(([a], [b]) => a.localeCompare(b));
			}

			metrics.attachmentDurationMs += totalDurationMs;
			metrics.attachmentFetchDurationMs += fetchDurationMs;
			metrics.attachmentCompareDurationMs += compareDurationMs;
			metrics.attachmentWriteDurationMs += writeDurationMs;
			if (failures.length) receiptComplete = false;
			for (const failure of failures) {
				const statusLabel = typeof failure.status === "number" ? ` (${failure.status})` : "";
				await logNote(`${noteLink} - attachment warning${statusLabel}: ${failure.message} (${failure.url})`);
				onAttachmentWarning?.({
					...failure,
					noteTitle,
					notePath: normalizePathSafe(noteFilePath),
				});
			}
			if (plugin.settings.embedImportedImages && fileNames.length > 0) {
				const existingNoteContent = await plugin.app.vault.adapter.read(noteFilePath);
				const [existingFrontmatter, existingBody] = extractFrontmatter(existingNoteContent);
				const bodyWithEmbeds = withManagedImageEmbeds(existingBody, [...retainedImageNames, ...fileNames]);
				const noteContentWithEmbeds = wrapMarkdown(existingFrontmatter, bodyWithEmbeds);
				if (noteContentWithEmbeds !== existingNoteContent) {
					const writeStartedAt = getNowMs();
					if (expectedMarkdown === existingNoteContent) await writeKnownContent(noteFilePath, noteContentWithEmbeds, existingNoteContent);
					else {
						// Preserve edits made during attachment fetch; do not acknowledge them.
						if (await plugin.app.vault.adapter.read(noteFilePath) !== existingNoteContent) throw new Error("A local note changed while attaching media.");
						await plugin.app.vault.adapter.write(noteFilePath, noteContentWithEmbeds);
					}
					metrics.writeNoteDurationMs += getNowMs() - writeStartedAt;
				}
			}
			if (expectedMarkdown !== undefined && await plugin.app.vault.adapter.read(noteFilePath) === expectedMarkdown) {
				await writeKnownContent(noteFilePath, expectedMarkdown, expectedMarkdown);
			}

			if (downloaded > 0) {
				const attachmentWord = downloaded === 1 ? "attachment" : "attachments";
				const skippedSuffix = skippedIdentical > 0 ? ` (${skippedIdentical} identical skipped)` : "";
				await logNote(`${noteLink} - downloaded ${downloaded} ${attachmentWord}${skippedSuffix}`);
			} else if (skippedIdentical > 0) {
				const skippedWord = skippedIdentical === 1 ? "attachment" : "attachments";
				await logNote(`${noteLink} - attachments up to date (${skippedIdentical} ${skippedWord} identical)`);
			}
		}
	} catch (err: unknown) {
		if (err instanceof SyncCancellationError) {
			throw err;
		}
		await flushLogSync(plugin, { batchKey: NOTE_LOG_BATCH_KEY });
		await logSync(
			plugin,
			`${attempt ? `Note (attempt ${attempt.id})` : noteLink} - error: ${JSON.stringify(safeSyncError(err))}`
		);
		throw err;
	} finally {
		conflictReservation?.release();
		metrics.totalDurationMs = getNowMs() - startedAt;
	}

	if (metrics.action !== "conflict" && receiptComplete) {
		getDeletionLedger(plugin)?.stageDownload(note, normalizePathSafe(noteFilePath));
	}
	return metrics;
}
