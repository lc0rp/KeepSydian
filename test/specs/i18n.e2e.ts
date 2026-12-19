import { browser, expect } from "@wdio/globals";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createTranslator } from "../../src/lang/index";
import { createPreparedSyncPlanFixture, createSyncPlanEntryFixture } from "../utils/fixtures/sync-plan";
import { focusVaultWindow, focusWindowContaining, isAndroid, routeAppCommandsToVault, settleAnimations } from "../helpers/vault-window";

async function resizeDesktop(width: number, height: number) {
	if (isAndroid()) return;
	await browser.executeObsidian((_, w, h) => {
		const remote = require("electron").remote ?? require("@electron/remote");
		remote.getCurrentWindow().setSize(w, h);
	}, width, height);
}

describe("Multilingual UI in an isolated Obsidian vault", () => {
	before(async () => {
		routeAppCommandsToVault();
		await focusVaultWindow();
		await browser.executeObsidian(({ app }) => {
			const plugin = app.plugins.getPlugin("keepsidian") as any;
			if (!plugin || plugin.settings.email || plugin.settings.token) throw new Error("Expected blank synthetic vault");
			document.querySelectorAll(".modal-close-button").forEach((el: HTMLElement) => el.click());
			plugin.subscriptionService.isSubscriptionActive = async () => false;
			plugin.subscriptionService.checkSubscription = async () => null;
			plugin.settings.autoSyncEnabled = false;
			plugin.settings.useDraftTranslations = false;
		});
		mkdirSync(resolve(".tmp/output/i18n"), { recursive: true });
	});

	it("applies beta languages directly from the selector", async () => {
		await browser.executeObsidian(({ app }) => {
			app.setting.open();
			app.setting.openTabById("keepsidian");
		});
		await focusWindowContaining('[data-keepsidian-role="language"]');
		await browser.$('[data-keepsidian-role="language"]').waitForExist();
		const options = await browser.$$('[data-keepsidian-role="language"] option').map((option) => option.getText());
		expect(options).toEqual(["Follow Obsidian", "English", "简体中文 - beta", "Русский - beta", "Deutsch - beta"]);
		await browser.$('[data-keepsidian-role="language"]').selectByAttribute("value", "zh");
		expect(await browser.$(".keepsidian-draft-translations").isExisting()).toBe(false);
		await browser.waitUntil(async () =>
			(await browser.$(".keepsidian-localized-settings").getText()).includes("界面语言")
		);
		await browser.executeObsidian(({ app }) => {
			app.setting.close();
		});
	});

	afterEach(async () => {
		await browser.executeObsidian(({ app }) => {
			app.setting.close();
			(app.plugins.getPlugin("keepsidian") as any).progressModal?.close();
		});
		await browser.$(".keepsidian-modal").waitForExist({ reverse: true });
		await resizeDesktop(1100, 900);
	});

	for (const locale of ["en", "zh", "ru", "de"] as const) {
		it(`renders ${locale} controls, persists preference, reviews synthetic notes without translating them`, async () => {
			const tr = createTranslator(locale, { includeDrafts: true });
			await focusVaultWindow();
			await browser.executeObsidian(({ app }) => {
				app.setting.open();
				app.setting.openTabById("keepsidian");
			});
			await focusWindowContaining('[data-keepsidian-role="language"]');
			await browser.$('[data-keepsidian-role="language"]').waitForExist();
			await browser.$('[data-keepsidian-role="language"]').selectByAttribute("value", locale);
			await browser.waitUntil(async () =>
				(await browser.$(".keepsidian-localized-settings").getText()).includes(tr.t("language.name"))
			);
			await expect(browser.$(".keepsidian-localized-settings")).toHaveText(
				expect.stringContaining(tr.t("language.description"))
			);
			const saved = await browser.executeObsidian(async ({ app }) => {
				const p = app.plugins.getPlugin("keepsidian") as any;
				return (await p.loadData()).language;
			});
			expect(saved).toBe(locale);
			const commandName = await browser.executeObsidian(
				({ app }) => app.commands.commands["keepsidian:open-sync-center"].name
			);
			expect(commandName).toContain(tr.t("commands.openSyncCenter"));
			await browser.saveScreenshot(resolve(`.tmp/output/i18n/${locale}-settings.png`));
			const title = '<img src=x onerror="window.noteExecuted=true"> 中文 Русский عربي é';
			const plan = createPreparedSyncPlanFixture("import", "import", [
				createSyncPlanEntryFixture("create", "Create", { title, path: "Synthetic/中文 Русский عربي.md" }),
				createSyncPlanEntryFixture("delete", "Delete", { id: "delete", title: "Synthetic removal" }),
			]);
			await browser.executeObsidian(({ app }, fixture) => {
				(window as any).noteExecuted = false;
				app.setting.close();
				const p = app.plugins.getPlugin("keepsidian") as any;
				p.progressModal?.close();
				p.progressModal = null;
				p.settings.lastSyncAttempt = null;
				p.lastSyncSummary = null;
				p.openSyncCenter();
				Object.assign(p.progressModal.options, {
					createSyncAttempt: undefined,
					getLastAttempt: () => null,
					isSupporterActive: async () => true,
					renderImportOptions: async () => undefined,
					buildSyncPlan: async () => fixture,
					runSyncPlan: async () => {
						throw new Error("Synthetic network error");
					},
				});
			}, plan);
			await settleAnimations();
			await browser.$(".keepsidian-modal-action--primary").waitForClickable();
			await browser.$(".keepsidian-modal-action--primary").click();
			await browser.$(".keepsidian-sync-plan-row").waitForExist();
			await expect(browser.$(".keepsidian-sync-plan-list")).toHaveText(expect.stringContaining(title));
			await expect(browser.$('[data-keepsidian-role="deletion-summary"]')).toHaveText(
				tr.t("deletion.download", { selected: 1 })
			);
			expect(await browser.execute(() => (window as any).noteExecuted)).toBe(false);
			expect(await browser.$(".keepsidian-sync-plan-list img").isExisting()).toBe(false);
			await resizeDesktop(430, 860);
			await browser.saveScreenshot(resolve(`.tmp/output/i18n/${locale}-review-narrow.png`));
			const overflow = await browser.execute(() => {
				const el = document.querySelector(".keepsidian-modal")!;
				return el.scrollWidth - el.clientWidth;
			});
			expect(overflow).toBeLessThanOrEqual(2);
			await browser.$(".keepsidian-modal-action--primary").waitForClickable();
			await browser.$(".keepsidian-modal-action--primary").click();
			await browser.waitUntil(async () =>
				(await browser.$(".keepsidian-modal-alert").getText()).includes(tr.t("sync.error.connection"))
			);
			await browser.saveScreenshot(resolve(`.tmp/output/i18n/${locale}-error.png`));
			if (locale === "ru") {
				await browser.executeObsidian(({ app }) => {
					(app.plugins.getPlugin("keepsidian") as any).settings.language = "en";
				});
				await browser.waitUntil(async () =>
					(await browser.$(".keepsidian-modal-alert").getText()).includes(
						createTranslator("en").t("sync.error.connection")
					)
				);
				await browser.executeObsidian(({ app }) => {
					(app.plugins.getPlugin("keepsidian") as any).settings.language = "ru";
				});
				await browser.waitUntil(async () =>
					(await browser.$(".keepsidian-modal-alert").getText()).includes(tr.t("sync.error.connection"))
				);
			}
			const upload = createPreparedSyncPlanFixture("push", "upload", [
				createSyncPlanEntryFixture("conflict-copy", "Conflict copy", {
					stage: "upload",
					mode: "push",
					title,
					path: "Synthetic/中文 Русский عربي.md",
					meta: { attachmentCount: 2, missingAttachmentCount: 1, uploadDetail: { pendingMerge: true } },
				}),
			]);
			await browser.executeObsidian(async ({ app }, fixture) => {
				const modal = (app.plugins.getPlugin("keepsidian") as any).progressModal;
				modal.options.getTwoWayGate = () => ({ allowed: true, reasons: [] });
				modal.options.buildSyncPlan = async () => fixture;
				await modal.beginReview("push");
			}, upload);
			await expect(browser.$(".keepsidian-sync-plan-list")).toHaveText(
				expect.stringContaining(tr.t("upload.conflictCopy"))
			);
			await expect(browser.$(".keepsidian-sync-plan-list")).toHaveText(
				expect.stringContaining(tr.t("upload.missingAttachments", { count: 1 }))
			);
			await expect(browser.$(".keepsidian-sync-plan-list")).toHaveText(expect.stringContaining(title));
			await browser.saveScreenshot(resolve(`.tmp/output/i18n/${locale}-upload-review.png`));
		});
	}

	it("reloads the saved choice and returns to English when selected", async () => {
		await browser.executeObsidian(async ({ app }) => {
			await app.plugins.disablePlugin("keepsidian");
			await app.plugins.enablePlugin("keepsidian");
			app.setting.open();
			app.setting.openTabById("keepsidian");
		});
		await focusWindowContaining('[data-keepsidian-role="language"]');
		await browser.$('[data-keepsidian-role="language"]').waitForExist();
		// Mobile getValue reads the attribute. A select holds its current choice in the DOM property.
		expect(await browser.$('[data-keepsidian-role="language"]').getProperty("value")).toBe("de");
		await browser.$('[data-keepsidian-role="language"]').selectByAttribute("value", "en");
		await browser.waitUntil(async () =>
			(await browser.$(".keepsidian-localized-settings").getText()).includes("Interface language")
		);
		await browser.executeObsidian(({ app }) => {
			app.setting.close();
		});
	});
});
