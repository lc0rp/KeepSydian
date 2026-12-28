/**
 * @jest-environment jsdom
 */
import { App, PluginSettingTab, Notice, Platform, Setting, requireApiVersion } from "obsidian";
import { KeepSidianSettingsTab } from "../../../../src/ui/settings/KeepSidianSettingsTab";
import KeepSidianPlugin from "../../../../src/main";
import { bindUiLanguage, refreshUiLanguage } from "../../../../src/lang/ui";
import { SubscriptionService } from "services/subscription";
import { DEFAULT_SETTINGS } from "../../../../src/types/keepsidian-plugin-settings";
import { exchangeOauthToken } from "../../../../src/integrations/google/keepToken";
import { LocalRegistrationError } from "../../../../src/integrations/google/accessV1Auth";
import { getTokenHelperState, runTokenHelper } from "../../../../src/integrations/google/tokenHelper";
import { TokenHelperInstallModal } from "../../../../src/ui/modals/TokenHelperInstallModal";

type CreateElOptions = {
	text?: string | DocumentFragment;
	attr?: Record<string, string | number | boolean | null>;
	cls?: string | string[];
};

type HTMLElementWithCreateEl = HTMLElement & {
	createEl(
		this: HTMLElementWithCreateEl,
		tag: string,
		options?: CreateElOptions | string,
		callback?: (el: HTMLElementWithCreateEl) => void
	): HTMLElementWithCreateEl;
	createDiv(
		this: HTMLElementWithCreateEl,
		options?: CreateElOptions | string,
		callback?: (el: HTMLElementWithCreateEl) => void
	): HTMLElementWithCreateEl;
};

type CreateElFn = HTMLElementWithCreateEl["createEl"];

type KeepSidianSettingsTabInternals = {
	addEmailSetting(containerEl: HTMLElement): void;
	addSyncTokenSetting(containerEl: HTMLElement): void;
	addSaveLocationSetting(containerEl: HTMLElement): void;
	addSubscriptionSettings(containerEl: HTMLElement): Promise<void>;
	addSupportSection(containerEl: HTMLElement): void;
	isValidEmail(email: string): boolean;
	handleTokenPaste(event: ClipboardEvent): Promise<void>;
	handleTokenHelperLaunch(): Promise<void>;
	renderSettings(focusRole?: "language"): Promise<void>;
};

jest.mock("../../../../src/ui/modals/NoteImportOptionsModal", () => ({
	NoteImportOptionsModal: jest.fn().mockImplementation(() => ({
		open: jest.fn(),
	})),
}));

jest.mock("../../../../src/integrations/google/keepToken", () => ({
	exchangeOauthToken: jest.fn(),
}));

jest.mock("../../../../src/integrations/google/tokenHelper", () => ({
	TOKEN_HELPER_SOURCE_URL: "https://github.com/lc0rp/keepsidian-token-helper",
	getTokenHelperState: jest.fn(),
	isTokenHelperInstalled: jest.fn(() => true),
	runTokenHelper: jest.fn(),
}));

jest.mock("../../../../src/ui/modals/TokenHelperInstallModal", () => ({
	TokenHelperInstallModal: jest.fn().mockImplementation(() => ({
		open: jest.fn(),
	})),
}));

function attachCreateEl(element: HTMLElement, createEl: CreateElFn): HTMLElementWithCreateEl {
	const elementWithCreate = element as HTMLElementWithCreateEl;
	elementWithCreate.createEl = createEl;
	const createDivImpl = function createDiv(
		this: HTMLElementWithCreateEl,
		options?: CreateElOptions | string,
		callback?: (el: HTMLElementWithCreateEl) => void
	) {
		return createEl.call(this, "div", options, callback);
	};
	elementWithCreate.createDiv = createDivImpl as unknown as typeof elementWithCreate.createDiv;
	elementWithCreate.createSpan = (options, callback) => elementWithCreate.createEl("span", options, callback);
	return elementWithCreate;
}

const createElImpl = function createEl(
	this: HTMLElementWithCreateEl,
	tag: string,
	opts?: CreateElOptions | string,
	callback?: (el: HTMLElementWithCreateEl) => void
): HTMLElementWithCreateEl {
	const element = attachCreateEl(document.createElement(tag), createElImpl as unknown as CreateElFn);
	if (typeof opts === "string") {
		element.className = opts;
	} else if (opts && typeof opts === "object") {
		const options = opts;
		if (typeof options.text === "string") {
			element.textContent = options.text;
		} else if (options.text instanceof DocumentFragment) {
			element.appendChild(options.text);
		}
		if (options.cls) {
			const classes = Array.isArray(options.cls) ? options.cls : String(options.cls).split(/\s+/).filter(Boolean);
			for (const cls of classes) {
				element.classList.add(String(cls));
			}
		}
		if (options.attr) {
			for (const [key, value] of Object.entries(options.attr)) {
				if (value === null) {
					element.removeAttribute(key);
				} else {
					element.setAttribute(key, String(value));
				}
			}
		}
	}
	this.appendChild(element);
	if (callback) {
		callback(element);
	}
	return element;
} as unknown as CreateElFn;

// Mock obsidian
jest.mock("obsidian", () => ({
	...jest.requireActual("obsidian"),
	requireApiVersion: jest.fn(() => false),
	requestUrl: jest.fn(),
	Notice: jest.fn(),
	setIcon: jest.fn(),
	Platform: { isDesktopApp: true, isMobileApp: false },
}));

const mockSubscriptionService = () => {
	return {
		getEmail: jest.fn().mockReturnValue("test@example.com"),
		isSubscriptionActive: jest.fn().mockResolvedValue(true),
		getCache: jest.fn().mockReturnValue(undefined),
		setCache: jest.fn(),
		fetchSubscriptionInfo: jest.fn(),
		checkSubscription: jest.fn().mockResolvedValue({
			plan_details: { plan_id: "test_plan" },
			metering_info: { usage: 10, limit: 100 },
		}),
	} as unknown as SubscriptionService;
};

describe("KeepSidianSettingsTab", () => {
	let app: App;
	let plugin: KeepSidianPlugin;
	let settingsTab: KeepSidianSettingsTab;
	let settingsTabInternals: KeepSidianSettingsTabInternals;
	const expectLayoutHooks = () => {
		const root = settingsTab.containerEl;
		const language = ".keepsidian-localized-settings .setting-item-control.keepsidian-language-control";
		const token = ".keepsidian-localized-settings .setting-item.keepsidian-token-setting";
		expect(root.querySelectorAll(language)).toHaveLength(1);
		expect(root.querySelector(`${language} > select[data-keepsidian-role="language"]`)).toBeTruthy();
		expect(root.querySelectorAll(token)).toHaveLength(1);
		expect(root.querySelector(`${token} .setting-item-control input[type="password"]`)).toBeTruthy();
	};

	const helperManifest = {
		version: "0.1.0",
		protocolVersion: 1,
		assets: [],
	};

	const TEST_MANIFEST = {
		id: "keepsidian",
		name: "KeepSidian",
		author: "lc0rp",
		version: "0.0.1",
		minAppVersion: "0.0.1",
		description: "Import Google Keep notes.",
	};

	beforeEach(() => {
		jest.resetModules();
		jest.clearAllMocks();
		(Notice as jest.Mock).mockImplementation(() => ({
			setMessage: jest.fn(),
			hide: jest.fn(),
		}));
		Platform.isDesktopApp = true;
		Platform.isMobileApp = false;
		app = new App();
		plugin = new KeepSidianPlugin(app, TEST_MANIFEST);
		plugin.settings = {
			...DEFAULT_SETTINGS,
			email: "",
			token: "",
			saveLocation: "",
			subscriptionCache: undefined,
			premiumFeatures: {
				autoSync: false,
				syncIntervalMinutes: 5,
				includeNotesTerms: [],
				excludeNotesTerms: [],
				includeColors: [],
				pinnedStatus: "all",
				archivedStatus: "active-only",
				updateTitle: false,
				suggestTags: false,
				maxTags: 5,
				tagPrefix: "",
				limitToExistingTags: false,
			},
		};
		plugin.subscriptionService = mockSubscriptionService();
		settingsTab = new KeepSidianSettingsTab(app, plugin);
		settingsTabInternals = settingsTab as unknown as KeepSidianSettingsTabInternals;
		attachCreateEl(settingsTab.containerEl, createElImpl);

		// Reset the exchangeOauthToken mock
		(exchangeOauthToken as jest.Mock).mockReset();
		(getTokenHelperState as jest.Mock).mockReset();
		(runTokenHelper as jest.Mock).mockReset();
		(TokenHelperInstallModal as jest.Mock).mockClear();
		(getTokenHelperState as jest.Mock).mockResolvedValue({
			status: "ready",
			helperPath: "/tmp/keepsidian-token-helper",
			installedVersion: "0.1.0",
		});
		(runTokenHelper as jest.Mock).mockImplementation(async (_plugin, onEvent) => {
			await onEvent({ type: "token", oauthToken: "oauth_token_value" });
		});
	});

	test("two-way sync defaults stay disabled for safety", () => {
		expect(DEFAULT_SETTINGS.twoWaySyncBackupAcknowledged).toBe(false);
		expect(DEFAULT_SETTINGS.twoWaySyncEnabled).toBe(false);
		expect(DEFAULT_SETTINGS.twoWaySyncAutoSyncEnabled).toBe(false);
	});

	test("should instantiate correctly", () => {
		expect(settingsTab).toBeInstanceOf(PluginSettingTab);
	});

	test("should display settings correctly", async () => {
		const spyAddEmailSetting = jest.spyOn(settingsTabInternals, "addEmailSetting");
		const spyAddSyncTokenSetting = jest.spyOn(settingsTabInternals, "addSyncTokenSetting");
		const spyAddSaveLocationSetting = jest.spyOn(settingsTabInternals, "addSaveLocationSetting");
		const spyAddSubscriptionSettings = jest.spyOn(settingsTabInternals, "addSubscriptionSettings");
		const spyAddSupportSection = jest.spyOn(settingsTabInternals, "addSupportSection");

		let definitions = settingsTab.getSettingDefinitions();
		expect(plugin.subscriptionService.isSubscriptionActive).not.toHaveBeenCalled();
		expect(definitions.flatMap(({ name, aliases }) => [name, ...aliases])).toEqual(
			expect.arrayContaining([
				"Interface language",
				"Email",
				"Sync token",
				"Note filename",
				"Sync interval (hours)",
				"Supporter key",
			])
		);

		await settingsTabInternals.renderSettings();

		expectLayoutHooks();
		expect(spyAddEmailSetting).toHaveBeenCalled();
		expect(spyAddSyncTokenSetting).toHaveBeenCalled();
		expect(spyAddSaveLocationSetting).toHaveBeenCalled();
		expect(spyAddSubscriptionSettings).toHaveBeenCalled();
		expect(spyAddSupportSection).toHaveBeenCalledTimes(2);
		const rows = settingsTab.containerEl.querySelectorAll(".keepsidian-localized-settings > *");
		expect(rows[0].classList.contains("keepsidian-support-row")).toBe(true);
		expect(rows[rows.length - 1].classList.contains("keepsidian-support-row")).toBe(true);
		const settingNames = Array.from(settingsTab.containerEl.querySelectorAll(".setting-item-name")).map(
			(element) => element.firstChild?.textContent ?? element.textContent
		);
		expect(settingNames.slice(0, 9)).toEqual([
			"Language", "Interface language",
			"Retrieve sync token",
			"Email",
			"Sync token",
			"Option 1: get a token with the wizard (desktop only)",
			"Option 2: get a token manually",
			"Enable debug logging",
			"Notes",
		]);
		const guidedRetrieval = Array.from(settingsTab.containerEl.querySelectorAll(".setting-item")).find(
			(element) =>
				element.querySelector(".setting-item-name")?.textContent ===
				"Option 1: get a token with the wizard (desktop only)"
		);
		expect(guidedRetrieval?.querySelector(".setting-item-description")?.textContent).toBe(
			"Wizard downloaded. The wizard opens a web browser, guides you through sign-in and gets your token. You need to download a small open-source tool first."
		);
		expect(guidedRetrieval?.textContent).not.toContain("[object DocumentFragment]");

		// A slower legacy render must not move focus into its replacement.
		const superseded = settingsTabInternals.renderSettings("language");
		const replacement = settingsTabInternals.renderSettings();
		const currentLanguage = settingsTab.containerEl.querySelector<HTMLSelectElement>(
			'[data-keepsidian-role="language"]'
		)!;
		const focus = jest.spyOn(currentLanguage, "focus");
		await Promise.all([superseded, replacement]);
		expect(focus).not.toHaveBeenCalled();

		// Simulate the host rebuilding its rows on update(), then compare with legacy display.
		const update = jest.fn(() => {
			settingsTab.containerEl.empty();
			definitions = settingsTab.getSettingDefinitions();
			for (const definition of definitions) {
				definition.render(new Setting(settingsTab.containerEl).setName(definition.name));
			}
		});
		Object.assign(settingsTab, { update });
		jest.mocked(requireApiVersion).mockReturnValueOnce(true);
		await settingsTabInternals.renderSettings();
		expect(update).toHaveBeenCalledTimes(1);
		expectLayoutHooks();
		expect(settingsTab.containerEl.querySelectorAll(".keepsidian-localized-settings > hr")).toHaveLength(4);
		expect(settingsTab.containerEl.querySelector(".setting-item .setting-item")).toBeNull();
		expect(
			Array.from(settingsTab.containerEl.querySelectorAll(".setting-item-name")).map(
				(element) => element.firstChild?.textContent ?? element.textContent
			)
		).toEqual(settingNames);

		// A second host update owns focus even if the first finishes late.
		jest.mocked(requireApiVersion).mockImplementation((version) => version === "1.13.0");
		const olderUpdate = settingsTabInternals.renderSettings("language");
		const newestUpdate = settingsTabInternals.renderSettings();
		const newestControl = settingsTab.containerEl.querySelector<HTMLSelectElement>(
			'[data-keepsidian-role="language"]'
		)!;
		const latestFocus = jest.spyOn(newestControl, "focus");
		await Promise.all([olderUpdate, newestUpdate]);
		expect(latestFocus).not.toHaveBeenCalled();
		expect(update).toHaveBeenCalledTimes(3);
		update.mockClear();

		const unbind = bindUiLanguage(() => plugin.settings);
		try {
			plugin.saveSettings = jest.fn().mockResolvedValue(undefined);
			jest.mocked(requireApiVersion).mockImplementation((version) => version === "1.13.0");
			const language = settingsTab.containerEl.querySelector<HTMLSelectElement>('[data-keepsidian-role="language"]')!;
			language.value = "de";
			language.dispatchEvent(new Event("change"));
			await new Promise((resolve) => window.setTimeout(resolve, 0));
			expect(update).toHaveBeenCalledTimes(1);
			expect(plugin.settings.language).toBe("de");
			expect(definitions.flatMap(({ name, aliases }) => [name, ...aliases])).toEqual(
				expect.arrayContaining(["Sprache der Oberfläche", "Dateiname der Notiz"])
			);
			const email = settingsTab.containerEl.querySelector<HTMLInputElement>('input[type="text"]')!;
			email.value = "edited@example.com";
			email.dispatchEvent(new Event("input"));
			expect(plugin.settings.email).toBe("edited@example.com");
			expect(plugin.saveSettings).toHaveBeenCalledTimes(2);
		} finally {
			jest.mocked(requireApiVersion).mockReturnValue(false);
			unbind();
			refreshUiLanguage();
		}
	});

	test("should hide helper retrieval on mobile", async () => {
		Platform.isDesktopApp = false;
		Platform.isMobileApp = true;

		await settingsTabInternals.renderSettings();

		expectLayoutHooks();
		expect(settingsTab.containerEl.textContent).toContain("On mobile, use a token synced from desktop");
		expect(settingsTab.containerEl.textContent).toContain("How to get a token");
		expect(settingsTab.containerEl.textContent).not.toContain("Option 1:");
		expect(settingsTab.containerEl.textContent).not.toContain("Option 2:");
		expect(settingsTab.containerEl.textContent).not.toContain("Launch wizard");
	});

	test("should validate email properly", () => {
		expect(settingsTabInternals.isValidEmail("test@example.com")).toBe(true);
		expect(settingsTabInternals.isValidEmail("invalid-email")).toBe(false);
	});

	test("should handle oauth2_4 token paste specially", async () => {
		const event = {
			preventDefault: jest.fn(),
			clipboardData: {
				getData: jest.fn().mockReturnValue("oauth2_4/token_value"),
			},
		} as unknown as ClipboardEvent;

		(exchangeOauthToken as jest.Mock).mockResolvedValue(undefined);

		await settingsTabInternals.handleTokenPaste(event);

		expect(event.preventDefault).toHaveBeenCalled();
		expect(exchangeOauthToken).toHaveBeenCalledWith(settingsTab, plugin, "oauth2_4/token_value");
	});

	test("shows the failing registration step when a manual paste fails", async () => {
		const error = new LocalRegistrationError("Google response");
		(exchangeOauthToken as jest.Mock).mockRejectedValue(error);
		await settingsTabInternals.handleTokenPaste({
			preventDefault: jest.fn(),
			clipboardData: { getData: () => "oauth2_4/test" },
		} as unknown as ClipboardEvent);
		expect(Notice).toHaveBeenCalledWith(error.message);
	});

	test("should let non-oauth2_4 pastes through normally", async () => {
		const event = {
			preventDefault: jest.fn(),
			clipboardData: {
				getData: jest.fn().mockReturnValue("any_other_text"),
			},
		} as unknown as ClipboardEvent;

		await settingsTabInternals.handleTokenPaste(event);

		expect(event.preventDefault).not.toHaveBeenCalled();
		expect(exchangeOauthToken).not.toHaveBeenCalled();
	});

	test("should launch installed token helper and exchange returned token", async () => {
		plugin.settings.email = "test@example.com";
		const noticeMock = jest.fn();
		(Notice as jest.Mock).mockImplementation((...args) => {
			noticeMock(...args);
			return {
				setMessage: jest.fn(),
				hide: jest.fn(),
			};
		});

		await settingsTabInternals.handleTokenHelperLaunch();

		expect(getTokenHelperState).toHaveBeenCalledWith(plugin);
		expect(runTokenHelper).toHaveBeenCalledWith(plugin, expect.any(Function));
		expect(exchangeOauthToken).toHaveBeenCalledWith(settingsTab, plugin, "oauth_token_value");
		expect(noticeMock).not.toHaveBeenCalledWith("Enter a valid email address before getting a token.");
	});

	test("should open install modal when helper is missing", async () => {
		plugin.settings.email = "test@example.com";
		(getTokenHelperState as jest.Mock).mockResolvedValue({
			status: "missing",
			latest: helperManifest,
		});

		await settingsTabInternals.handleTokenHelperLaunch();

		expect(TokenHelperInstallModal).toHaveBeenCalledWith(
			app,
			expect.objectContaining({
				plugin,
				manifest: helperManifest,
				mode: "install",
			})
		);
		expect(runTokenHelper).not.toHaveBeenCalled();
	});

	test("should open update modal when helper is outdated", async () => {
		plugin.settings.email = "test@example.com";
		(getTokenHelperState as jest.Mock).mockResolvedValue({
			status: "outdated",
			helperPath: "/tmp/helper",
			installedVersion: "0.0.1",
			latest: helperManifest,
		});

		await settingsTabInternals.handleTokenHelperLaunch();

		expect(TokenHelperInstallModal).toHaveBeenCalledWith(
			app,
			expect.objectContaining({
				plugin,
				manifest: helperManifest,
				mode: "update",
			})
		);
	});

	test("should block helper on mobile", async () => {
		Platform.isDesktopApp = false;
		Platform.isMobileApp = true;
		plugin.settings.email = "test@example.com";

		const noticeMock = jest.fn();
		(Notice as jest.Mock).mockImplementation((...args) => {
			noticeMock(...args);
			return {
				setMessage: jest.fn(),
				hide: jest.fn(),
			};
		});

		await settingsTabInternals.handleTokenHelperLaunch();

		expect(runTokenHelper).not.toHaveBeenCalled();
		expect(noticeMock).toHaveBeenCalledWith(
			"The token helper works on desktop only. Paste a token instead."
		);
	});

	test("should show notice when helper is triggered without valid email", async () => {
		plugin.settings.email = "";

		const noticeMock = jest.fn();
		(Notice as jest.Mock).mockImplementation((...args) => {
			noticeMock(...args);
			return {
				setMessage: jest.fn(),
				hide: jest.fn(),
			};
		});

		await settingsTabInternals.handleTokenHelperLaunch();

		expect(noticeMock).toHaveBeenCalledWith("Enter a valid email address before getting a token.");
	});
});
