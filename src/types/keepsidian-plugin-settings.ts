import { DEFAULT_PREMIUM_FEATURES, PremiumFeatureSettings, SubscriptionCache } from "./subscription";
import type { TokenHelperManifest } from "./token-helper";
import type { LastSyncAttempt } from "./sync-attempt";
import type { LanguagePreference } from "../lang/ui";

export type SyncMode = "import" | "push" | "two-way";
export type SaveLocationMode = "custom" | "daily-notes";
export type SyncRunStatus = "success" | "warning" | "failed" | "canceled";

export const LEGACY_SAVE_LOCATION = "/Google Keep";
export const NEW_INSTALL_SAVE_LOCATION = "/KeepSidian";
export const DEFAULT_SAVE_LOCATION_MODE: SaveLocationMode = "custom";
export const DEFAULT_NOTE_FILE_NAME_PATTERN = "{title}";

export interface LastSyncSummary {
	timestamp: number;
	processedNotes: number;
	totalNotes?: number | null;
	success: boolean;
	status?: SyncRunStatus;
	attachmentWarnings?: number;
	mode: SyncMode;
}

export interface KeepSidianPluginSettings {
	language?: LanguagePreference;
	useDraftTranslations?: boolean;
	enrichmentLedgerInitialized?: boolean;
	enrichmentApplicationJournalInitialized?: boolean;
	email: string;
	token: string;
	syncTokenSecretId: string;
	supporterKey?: string;
	supporterKeySecretId: string;
	supporterKeyConfigured: boolean;
	supporterKeyIdentity?: string;
	saveLocation: string;
	saveLocationMode: SaveLocationMode;
	noteFileNamePattern: string;
	embedImportedImages: boolean;
	oauthFlow: "desktop" | "webviewer";
	oauthDebugMode: boolean;
	oauthPlaywrightUseSystemBrowser: boolean;
	tokenHelperPath?: string;
	tokenHelperVersion?: string;
	tokenHelperLastCheckedAt?: number;
	tokenHelperConsentAcceptedAt?: number;
	tokenHelperLastSeenReleaseId?: number;
	tokenHelperCheckedForPluginVersion?: string;
	tokenHelperCompatibleManifest?: TokenHelperManifest;
	tokenHelperInstalledManifest?: TokenHelperManifest;
	subscriptionCache?: SubscriptionCache;
	premiumFeatures: PremiumFeatureSettings;
	gdriveToken?: string;
	gdriveTokenSecretId: string;
	gdriveRefreshToken?: string;
	gdriveRefreshTokenSecretId: string;
	gdriveSaveLocation?: string;
	autoSyncEnabled: boolean;
	autoSyncIntervalHours: number;
	lastSyncSummary: LastSyncSummary | null;
	lastSyncLogPath?: string | null;
	lastSyncAttempt?: LastSyncAttempt;
	keepSidianLastSuccessfulSyncDate?: string | null;
	frontmatterPascalCaseFixApplied?: boolean;
	twoWaySyncBackupAcknowledged: boolean;
	twoWaySyncEnabled: boolean;
	twoWaySyncAutoSyncEnabled: boolean;
	keepArchiveCopiesEnabled: boolean;
}

export const DEFAULT_SETTINGS: KeepSidianPluginSettings = {
	language: "system",
	useDraftTranslations: false,
	email: "",
	token: "",
	syncTokenSecretId: "google-sync-token",
	supporterKey: undefined,
	supporterKeySecretId: "keepsidian-supporter-key",
	supporterKeyConfigured: false,
	supporterKeyIdentity: undefined,
	saveLocation: NEW_INSTALL_SAVE_LOCATION,
	saveLocationMode: DEFAULT_SAVE_LOCATION_MODE,
	noteFileNamePattern: DEFAULT_NOTE_FILE_NAME_PATTERN,
	embedImportedImages: false,
	oauthFlow: "desktop",
	oauthDebugMode: false,
	oauthPlaywrightUseSystemBrowser: true,
	tokenHelperPath: undefined,
	tokenHelperVersion: undefined,
	tokenHelperLastCheckedAt: undefined,
	tokenHelperConsentAcceptedAt: undefined,
	tokenHelperLastSeenReleaseId: undefined,
	tokenHelperCheckedForPluginVersion: undefined,
	tokenHelperCompatibleManifest: undefined,
	tokenHelperInstalledManifest: undefined,
	subscriptionCache: undefined,
	premiumFeatures: DEFAULT_PREMIUM_FEATURES,
	gdriveToken: undefined,
	gdriveTokenSecretId: "google-drive-access-token",
	gdriveRefreshToken: undefined,
	gdriveRefreshTokenSecretId: "google-drive-refresh-token",
	gdriveSaveLocation: undefined,
	autoSyncEnabled: false,
	autoSyncIntervalHours: 24,
	lastSyncSummary: null,
	lastSyncLogPath: null,
	keepSidianLastSuccessfulSyncDate: null,
	frontmatterPascalCaseFixApplied: false,
	twoWaySyncBackupAcknowledged: false,
	twoWaySyncEnabled: false,
	twoWaySyncAutoSyncEnabled: false,
	keepArchiveCopiesEnabled: true,
};

/** A cleared input uses the note destination default. Only an explicit slash selects the vault root. */
export function effectiveSaveLocation(value: string): string {
	return value.trim() || NEW_INSTALL_SAVE_LOCATION;
}

export function normalizeRootedVaultPath(value: string): string {
	const trimmedValue = value.trim();
	if (!trimmedValue) {
		return "";
	}

	return trimmedValue.startsWith("/") ? trimmedValue : `/${trimmedValue}`;
}

export function resolveLoadedSettings(
	saved: Partial<KeepSidianPluginSettings> | null | undefined
): KeepSidianPluginSettings {
	const merged = { ...DEFAULT_SETTINGS, ...(saved ?? {}) };
	const language = saved?.language;
	merged.language = language === "en" || language === "zh" || language === "ru" || language === "de" ? language : "system";
	merged.useDraftTranslations = saved?.useDraftTranslations === true;
	merged.keepArchiveCopiesEnabled = saved?.keepArchiveCopiesEnabled !== false;
	merged.premiumFeatures = {
		...DEFAULT_PREMIUM_FEATURES,
		...(saved?.premiumFeatures ?? {}),
	};

	if (saved && typeof saved.saveLocation === "undefined") {
		merged.saveLocation = LEGACY_SAVE_LOCATION;
	}

	merged.saveLocationMode = DEFAULT_SAVE_LOCATION_MODE;

	if (saved && typeof saved.noteFileNamePattern === "undefined") {
		merged.noteFileNamePattern = DEFAULT_NOTE_FILE_NAME_PATTERN;
	}

	merged.saveLocation = normalizeRootedVaultPath(merged.saveLocation);

	return merged;
}
