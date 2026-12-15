import { t, getUiTranslator } from "../../lang/ui";
import { normalizeLanguagePreference, refreshUiLanguage } from "../../lang/ui";
import type { MessageKey } from "../../lang/types";
import KeepSidianPlugin from "main";
import { PluginSettingTab, App, Notice, Platform, Setting, requireApiVersion } from "obsidian";
import { exchangeOauthToken } from "../../integrations/google/keepToken";
import { getTokenHelperState, isTokenHelperInstalled, runTokenHelper } from "@integrations/google/tokenHelper";
import {
	endRetrievalWizardSession,
	logRetrievalWizardEvent,
	startRetrievalWizardSession,
} from "@integrations/google/retrievalSessionLogger";
import { TokenHelperInstallModal } from "@ui/modals/TokenHelperInstallModal";
import { addAutoSyncSettings as addAutoSyncSettingsSection } from "./KeepSidianSettingsTab/autoSyncSettings";
import {
	addEmailSetting as addEmailSettingSection,
	addGithubInstructionsLink as addGithubInstructionsLinkSection,
	addSaveLocationSetting as addSaveLocationSettingSection,
	addSubscriptionSettings as addSubscriptionSettingsSection,
	addSupportSection as addSupportSectionSection,
} from "./KeepSidianSettingsTab/commonSettings";
import {
	addSyncTokenSetting as addSyncTokenSettingSection,
} from "./KeepSidianSettingsTab/tokenSettings";

interface SettingsSection {
	name: MessageKey;
	aliases: MessageKey[];
	render: (container: HTMLElement) => void | Promise<void>;
}

export class KeepSidianSettingsTab extends PluginSettingTab {
	private plugin: KeepSidianPlugin;
	private sectionsReady?: Promise<void>;

	constructor(app: App, plugin: KeepSidianPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	private isValidEmail(email: string): boolean {
		const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
		return emailRegex.test(email);
	}

	private isLikelyLongLivedToken(token?: string | null): boolean {
		const trimmed = token?.trim();
		if (!trimmed) {
			return false;
		}

		const normalized = trimmed.toLowerCase();
		if (normalized.includes("oauth2_")) {
			return false;
		}

		return trimmed.length >= 20;
	}

	// Obsidian 1.13+ indexes these definitions at registration. Only render callbacks may start I/O.
	getSettingDefinitions() {
		return this.settingsSections().map(({ name, aliases, render }) => ({
			name: t(name),
			aliases: aliases.map((key) => t(key)),
			render: (setting: Setting) => {
				// Keep the search target, but avoid nesting setting rows inside another control row.
				setting.settingEl.classList.remove("setting-item");
				setting.settingEl.empty();
				const container = this.localizedContainer(setting.settingEl);
				const ready = render(container);
				if (ready) this.sectionsReady = ready;
				// A keyboard search focuses the section wrapper. Forward it only while
				// the user is still there, including when subscription rendering is slow.
				setting.settingEl.addEventListener("focus", () => {
					void Promise.resolve(ready).then(() => {
						const target = setting.settingEl;
						if (target.ownerDocument.activeElement !== target) return;
						const control = container.querySelector<HTMLElement>("[data-keepsidian-key-action-row] button:not(:disabled)") ??
							container.querySelector<HTMLElement>(
								".setting-item-control :is(select, input:not([type=hidden]), button, a[href], .checkbox-container):not(:disabled)"
							);
						control?.focus();
					}, () => { /* The renderer handles failures. There is no control to focus. */ });
				});
			},
		}));
	}

	display(): void {
		void this.renderSettings();
	}

	private async renderSettings(
		// The pinned Obsidian 1.12 types predate SettingTab.update().
		this: KeepSidianSettingsTab & { update?: () => void },
		focusRole?: "language" | "draft-translations"
	): Promise<void> {
		const focusedRole =
			focusRole ??
			(this.containerEl.contains(document.activeElement)
				? document.activeElement?.closest("[data-keepsidian-role]")?.getAttribute("data-keepsidian-role")
				: null);
		if (requireApiVersion("1.13.0")) {
			this.update?.();
			const ready = this.sectionsReady;
			await ready;
			if (this.sectionsReady !== ready) return;
		} else {
			this.containerEl.empty();
			const container = this.localizedContainer(this.containerEl);
			for (const section of this.settingsSections()) {
				const ready = section.render(container);
				if (ready) {
					await ready;
					if (!this.containerEl.contains(container)) return;
				}
			}
		}
		if (focusedRole === "language" || focusedRole === "draft-translations") {
			this.containerEl.querySelector<HTMLElement>(`[data-keepsidian-role="${focusedRole}"]`)?.focus();
		}
	}

	private localizedContainer(parent: HTMLElement): HTMLElement {
		this.containerEl.classList.add("keepsidian-settings-tab");
		const container = parent.createDiv();
		container.classList.add("keepsidian-localized-settings");
		container.lang = getUiTranslator().locale;
		return container;
	}

	private settingsSections(): SettingsSection[] {
		const divider = (el: HTMLElement) => el.createEl("hr", { cls: "keepsidian-settings-hr" });
		// Both sections check subscription status. Let the first finish populating the cache.
		let syncReady: Promise<void> | undefined;
		return [
			{
				name: "language.name",
				aliases: ["language.heading", "language.drafts"],
				render: (el) => {
					this.addLanguageSettings(el);
					this.addSupportSection(el);
				},
			},
			{
				name: "settings.email.name",
				aliases: ["settings.email.description"],
				render: (el) => {
					new Setting(el).setName(t("settings.retrieve")).setHeading();
					this.addEmailSetting(el);
				},
			},
			{
				name: "settings.token.name",
				aliases: Platform.isDesktopApp
					? ["settings.retrieve", "settings.token.guided", "settings.token.manual", "settings.debug.name"]
					: ["settings.retrieve", "settings.token.mobileInstructions"],
				render: (el) => {
					this.addSyncTokenSetting(el);
					divider(el);
				},
			},
			{
				name: "settings.saveLocation.name",
				aliases: ["common.notes", "settings.filename.name", "settings.images.name"],
				render: (el) => {
					new Setting(el).setName(t("common.notes")).setHeading();
					this.addSaveLocationSetting(el);
					divider(el);
				},
			},
			{
				name: "settings.background.heading",
				aliases: [
					"settings.background.name",
					"settings.interval.name",
					"settings.keepArchiveCopies.name",
					"settings.twoWay.heading",
					"settings.backup.name",
					"settings.optIn.name",
					"settings.twoWay.name",
					"settings.twoWay.background",
				],
				render: (el) => {
					syncReady = this.addAutoSyncSettings(el).then(() => {
						divider(el);
					});
					return syncReady;
				},
			},
			{
				name: "supporter.heading",
				aliases: [
					"supporter.key.name",
					"supporter.subscribe",
					"supporter.billing",
					"supporter.include.name",
					"supporter.exclude.name",
					"supporter.colors.name",
					"supporter.pinned.name",
					"supporter.archived.name",
					"supporter.smartTitles.name",
					"supporter.autoTags.name",
					"settings.maxTags",
					"settings.tagPrefix",
					"settings.existingTags",
				],
				render: async (el) => {
					await syncReady;
					await this.addSubscriptionSettings(el);
					divider(el);
					this.addSupportSection(el);
				},
			},
		];
	}

	private addLanguageSettings(containerEl: HTMLElement): void {
		new Setting(containerEl).setName(t("language.heading")).setHeading();
		const languageSetting = new Setting(containerEl);
		languageSetting.controlEl.classList.add("keepsidian-language-control");
		languageSetting
			.setName(t("language.name"))
			.setDesc(t("language.description"))
			.addDropdown((dropdown) => {
				dropdown.selectEl.setAttribute("data-keepsidian-role", "language");
				dropdown.selectEl.setAttribute("aria-label", t("language.name"));
				dropdown.selectEl.closest(".setting-item")?.addEventListener("focus", () => dropdown.selectEl.focus());
				dropdown.addOptions({ system: t("language.system"), en: "English", zh: "简体中文 (草稿)", ru: "Русский (черновик)", de: "Deutsch (Entwurf)" })
					.setValue(this.plugin.settings.language ?? "system")
					.onChange(async (value) => {
						this.plugin.settings.language = normalizeLanguagePreference(value);
						await this.plugin.saveSettings();
						refreshUiLanguage();
						await this.renderSettings("language");
					});
			});
		new Setting(containerEl)
			.setName(t("language.drafts"))
			.setDesc(t("language.draftDescription"))
			.setClass("keepsidian-draft-translations")
			.addToggle((toggle) => {
				toggle.setValue(this.plugin.settings.useDraftTranslations === true).onChange(async (value) => {
					this.plugin.settings.useDraftTranslations = value;
					await this.plugin.saveSettings();
					refreshUiLanguage();
					await this.renderSettings("draft-translations");
				});
			});
		const draftControl = containerEl.querySelector<HTMLElement>(".keepsidian-draft-translations .checkbox-container, .keepsidian-draft-translations input");
		draftControl?.setAttribute("data-keepsidian-role", "draft-translations");
		draftControl?.setAttribute("aria-label", t("language.drafts"));
		if (draftControl && draftControl.tagName !== "INPUT") {
			draftControl.setAttribute("role", "switch");
			draftControl.setAttribute("aria-checked", String(this.plugin.settings.useDraftTranslations === true));
			const input = draftControl.querySelector("input");
			input?.setAttribute("aria-hidden", "true");
			input?.setAttribute("tabindex", "-1");
			input?.addEventListener("focus", () => draftControl.focus());
			draftControl.closest(".setting-item")?.addEventListener("focus", () => draftControl.focus());
			draftControl.addEventListener("keydown", (event) => {
				if (event.key === "Tab" && event.shiftKey) {
					event.preventDefault();
					event.stopImmediatePropagation();
					containerEl.querySelector<HTMLSelectElement>('[data-keepsidian-role="language"]')?.focus();
					return;
				}
				if (event.key !== " " && event.key !== "Enter") return;
				event.preventDefault();
				event.stopImmediatePropagation();
				if (!event.repeat) draftControl.click();
			}, true);
		}
		for (const role of ["language", "draft-translations"]) {
			const control = containerEl.querySelector<HTMLElement>(`[data-keepsidian-role="${role}"]`);
			const description = control?.closest(".setting-item")?.querySelector(".setting-item-description");
			if (description) {
				description.id = `keepsidian-${role}-description`;
				control?.setAttribute("aria-describedby", description.id);
			}
		}
	}

	private addSupportSection(containerEl: HTMLElement): void {
		addSupportSectionSection(this.plugin, containerEl);
	}

	private async addSubscriptionSettings(containerEl: HTMLElement): Promise<void> {
		await addSubscriptionSettingsSection(this.plugin, containerEl, async () => {
			const scrollTop = this.containerEl.scrollTop;
			await this.renderSettings();
			this.containerEl.scrollTop = scrollTop;
		});
	}

	private addEmailSetting(containerEl: HTMLElement): void {
		addEmailSettingSection(this.plugin, containerEl);
	}

	private addSyncTokenSetting(containerEl: HTMLElement): void {
		addSyncTokenSettingSection(containerEl, {
			plugin: this.plugin,
			helperInstalled: isTokenHelperInstalled(this.plugin),
			isLikelyLongLivedToken: (token) => this.isLikelyLongLivedToken(token),
			onTokenPaste: async (event) => {
				await this.handleTokenPaste(event);
			},
			onHelperLaunch: async () => {
				await this.handleTokenHelperLaunch();
			},
			onExchangeOauthToken: async (token) => {
				await exchangeOauthToken(this, this.plugin, token);
			},
			addGithubInstructionsLink: (setting) => {
				this.addGithubInstructionsLink(setting);
			},
		});
	}

	private addGithubInstructionsLink(setting: Setting): void {
		addGithubInstructionsLinkSection(setting);
	}

	private async handleTokenPaste(event: ClipboardEvent): Promise<void> {
		const pastedText = event.clipboardData?.getData("text");
		if (pastedText && pastedText.trim().startsWith("oauth2_4")) {
			event.preventDefault();
			await exchangeOauthToken(this, this.plugin, pastedText.trim());
			this.display();
		}
	}

	private async handleTokenHelperLaunch(): Promise<void> {
		if (!this.plugin.settings.email || !this.isValidEmail(this.plugin.settings.email)) {
			new Notice(t("notices.invalidEmail"));
			return;
		}
		if (!Platform.isDesktopApp) {
			new Notice(t("notices.helperDesktopOnly"));
			return;
		}
		const sessionMetadata = {
			email: this.plugin.settings.email,
			pluginVersion: this.plugin.manifest.version,
			flow: "token-helper",
		};
		await startRetrievalWizardSession(this.plugin, sessionMetadata);
		await logRetrievalWizardEvent("info", "Token helper button clicked", sessionMetadata);
		const notice = new Notice(t("helper.checking"), 0);
		try {
			const state = await getTokenHelperState(this.plugin);
			if (state.status === "ready") {
				notice.setMessage(t("onboarding.helper.launching"));
				await this.runInstalledTokenHelper(notice);
				return;
			}
			notice.hide();
			if (state.status === "missing" || state.status === "outdated" || state.status === "incompatible") {
				new TokenHelperInstallModal(this.app, {
					plugin: this.plugin,
					manifest: state.latest,
					mode: state.status === "outdated" ? "update" : state.status === "incompatible" ? "replace" : "install",
					onManual: () => {
						new Notice("Use the manual retrieval option below, then paste the token into the sync token field.");
					},
					onToken: async (oauthToken) => {
						await exchangeOauthToken(this, this.plugin, oauthToken);
						await endRetrievalWizardSession("success", { flow: "token-helper" });
						this.display();
					},
					onError: async (message) => {
						new Notice(message);
						await logRetrievalWizardEvent("error", "Token helper failed", { errorMessage: message });
					},
					onComplete: () => {
						this.display();
					},
				}).open();
				return;
			}
			new Notice(t("helper.manualNext"));
			await logRetrievalWizardEvent("error", "Token helper unavailable", { reason: state.reason });
			await endRetrievalWizardSession("error", { flow: "token-helper", reason: state.reason });
		} catch (error) {
			notice.hide();
			const message = error instanceof Error ? error.message : t("helper.failed");
			new Notice(message);
			await logRetrievalWizardEvent("error", "Token helper failed", { errorMessage: message });
			await endRetrievalWizardSession("error", {
				flow: "token-helper",
				reason: message,
			});
		}
	}

	private async runInstalledTokenHelper(notice: Notice): Promise<void> {
		await runTokenHelper(this.plugin, async (event) => {
			if (event.type === "progress") {
				notice.setMessage(event.message);
				return;
			}
			if (event.type === "token") {
				await exchangeOauthToken(this, this.plugin, event.oauthToken);
				notice.hide();
				await endRetrievalWizardSession("success", { flow: "token-helper" });
				this.display();
			}
			if (event.type === "error") {
				throw new Error(event.message);
			}
		});
	}

	private addSaveLocationSetting(containerEl: HTMLElement): void {
		addSaveLocationSettingSection(this.plugin, containerEl);
	}

	private async addAutoSyncSettings(containerEl: HTMLElement): Promise<void> {
		await addAutoSyncSettingsSection(this.plugin, containerEl);
	}
}
