import { browser, expect } from "@wdio/globals";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { focusVaultWindow, focusWindowContaining, isAndroid, routeAppCommandsToVault, settleAnimations } from "../helpers/vault-window";

describe("Settings reflow (synthetic vault)", () => {
	it("fits localized settings while preserving host tabs and navigation", async () => {
		routeAppCommandsToVault();
		await focusVaultWindow();
		const android = isAndroid();
		const width = await browser.execute(() => innerWidth);
		const evidenceDir = resolve(`.tmp/output/i18n-settings-boundary/${android ? "android" : "desktop"}-${width}`);
		mkdirSync(evidenceDir, { recursive: true });
		const measure = async (name: string) => {
			await settleAnimations();
			const result = await browser.execute(() => {
				const rect = (element: Element) => {
					const bounds = element.getBoundingClientRect();
					const style = getComputedStyle(element);
					return {
						className: element.className,
						lang: element.getAttribute("lang"),
						width: bounds.width,
						left: bounds.left,
						right: bounds.right,
						clientWidth: element.clientWidth,
						scrollWidth: element.scrollWidth,
						paddingLeft: style.paddingLeft,
						paddingRight: style.paddingRight,
						minWidth: style.minWidth,
						maxWidth: style.maxWidth,
						flex: style.flex,
						boxSizing: style.boxSizing,
						overflowX: style.overflowX,
					};
				};
				const selectors = [
					".modal.mod-settings",
					".vertical-tabs-container",
					".vertical-tab-header",
					".vertical-tab-content-container",
					".vertical-tab-content",
					".keepsidian-localized-settings",
				];
				return {
					innerWidth,
					outerWidth,
					innerHeight,
					outerHeight,
					mobile: document.body.classList.contains("is-mobile"),
					activeTab: document.querySelector(
						document.body.classList.contains("is-mobile") ? ".mod-settings .modal-title" : ".vertical-tab-nav-item.is-active"
					)?.textContent,
					pluginStylesPresent: Array.from(document.querySelectorAll("style")).some((style) =>
						style.textContent?.includes(".keepsidian-localized-settings")
					),
					elements: Object.fromEntries(
						selectors.map((selector) => [selector, Array.from(document.querySelectorAll(selector)).map(rect)])
					),
					overflowing: Array.from(document.querySelectorAll(".vertical-tab-content *"))
						.filter((element) => {
							const bounds = element.getBoundingClientRect();
							return bounds.width > 0 && bounds.right > innerWidth;
						})
						.slice(0, 20)
						.map((element) => ({ ...rect(element), tag: element.tagName, text: element.textContent?.slice(0, 100) })),
				};
			});
			writeFileSync(resolve(evidenceDir, `${name}.json`), JSON.stringify(result, null, 2));
			await browser.saveScreenshot(resolve(evidenceDir, `${name}.png`));
			return result;
		};
		const openGeneral = async () => {
			if (android && await browser.$(".mod-settings .vertical-tab-content").isExisting()) {
				await browser.$(".mod-settings .modal-setting-back-button").click();
			}
			const general = browser.$(android ? ".vertical-tab-nav-item-title=General" : ".vertical-tab-nav-item=General");
			await general.waitForClickable();
			await general.click();
			await browser.$(".vertical-tab-content .setting-item").waitForDisplayed();
		};
		await browser.executeObsidian(async ({ app }, mobile) => {
			const p = app.plugins.getPlugin("keepsidian") as any;
			if (!p || p.settings.email || p.settings.token) throw new Error("Expected blank synthetic vault");
			document.querySelectorAll(".modal-close-button").forEach((el: HTMLElement) => el.click());
			await app.plugins.disablePlugin("keepsidian");
			app.setting.open();
			if (!mobile) app.setting.openTabById("general");
		}, android);
		if (android) await openGeneral();
		await focusWindowContaining(".vertical-tab-content .setting-item");
		await browser.$(".vertical-tab-content .setting-item").waitForExist();
		expect(await browser.executeObsidian(({ app }) => !!app.plugins.getPlugin("keepsidian"))).toBe(false);
		const general = await measure("host-general-plugin-disabled");
		expect(general.activeTab).toBe("General");
		expect(general.pluginStylesPresent).toBe(false);
		await browser.executeObsidian(({ app }) => {
			app.setting.openTabById("editor");
		});
		await focusWindowContaining(".vertical-tab-content .setting-item");
		await browser.$(".vertical-tab-content .setting-item").waitForExist();
		const editor = await measure("host-editor-plugin-disabled");
		expect(editor.activeTab).toBe("Editor");
		expect(editor.pluginStylesPresent).toBe(false);
		await browser.executeObsidian(async ({ app }) => {
			await app.plugins.enablePlugin("keepsidian");
			const p = app.plugins.getPlugin("keepsidian") as any;
			p.subscriptionService.isSubscriptionActive = async () => false;
			p.subscriptionService.checkSubscription = async () => null;
		});
		const contentBoxWidth = (result: typeof general) => {
			const box = result.elements[".vertical-tab-content"][0];
			return box.clientWidth - Number.parseFloat(box.paddingLeft) - Number.parseFloat(box.paddingRight);
		};
		// Record the host baseline separately from the plugin's scoped padding fix.
		// The test does not inject layout styles or change host navigation.
		expect(contentBoxWidth(editor)).toBeCloseTo(contentBoxWidth(general), 0);
		if (!android && width === 320) {
			expect(contentBoxWidth(general)).toBeLessThan(44); // narrower than the host's own switch
			for (const baseline of [general, editor]) {
				const content = baseline.elements[".vertical-tab-content"][0];
				expect(content.scrollWidth).toBeGreaterThan(content.clientWidth);
			}
		}
		for (const locale of ["en", "zh", "ru", "de"]) {
			await browser.executeObsidian(async ({ app }, value) => {
				const p = app.plugins.getPlugin("keepsidian") as any;
				p.settings.language = value;
				p.settings.useDraftTranslations = true;
				await p.saveSettings();
				app.setting.openTabById("keepsidian");
			}, locale);
			await focusWindowContaining(".keepsidian-localized-settings");
			await browser.$(".keepsidian-localized-settings").waitForExist();
			await browser.waitUntil(
				async () =>
					await browser.execute(() => document.querySelectorAll(".keepsidian-localized-settings > hr").length === 4)
			);
			const plugin = await measure(`plugin-${locale}-host-layout`);
			expect(plugin.pluginStylesPresent).toBe(true);
			const pluginContent = plugin.elements[".vertical-tab-content"][0];
			const baselineContent = general.elements[".vertical-tab-content"][0];
			expect(pluginContent.width).toBeCloseTo(baselineContent.width, 0);
			expect(pluginContent.paddingLeft).toBe(!android && width <= 520 ? "8px" : baselineContent.paddingLeft);
			expect(pluginContent.paddingRight).toBe(!android && width <= 520 ? "8px" : baselineContent.paddingRight);
			if (android) {
				expect(plugin.activeTab).toBe("KeepSydian");
				await expect(browser.$(".mod-settings .modal-setting-back-button")).toBeDisplayed();
			} else {
				expect(plugin.elements[".vertical-tab-header"][0].width).toBeCloseTo(
					general.elements[".vertical-tab-header"][0].width,
					0
				);
			}
			const roots = plugin.elements[".keepsidian-localized-settings"];
			expect(roots.length).toBeGreaterThan(0);
			for (const root of roots) {
				expect(root.lang).toBe(locale);
				expect(root.width).toBeCloseTo(contentBoxWidth(plugin), 0);
				expect(root.scrollWidth - root.clientWidth).toBeLessThanOrEqual(2);
				if (!android && width === 320) expect(root.width).toBeGreaterThanOrEqual(90);
			}
			expect(await browser.$('[data-keepsidian-role="language"]').getProperty("value")).toBe(locale);
			expect(pluginContent.scrollWidth - pluginContent.clientWidth).toBeLessThanOrEqual(2);

			// Switching away must not carry the plugin's padding rule into a core tab.
			await openGeneral();
			const after = await measure(`host-general-after-${locale}`);
			expect(after.activeTab).toBe("General");
			expect(after.elements[".vertical-tab-content"][0].className).not.toContain("keepsidian-settings-tab");
			expect(after.elements[".vertical-tab-content"][0]).toEqual(baselineContent);
			if (!android) expect(after.elements[".vertical-tab-header"][0]).toEqual(general.elements[".vertical-tab-header"][0]);
		}
		expect(await browser.execute(() => document.body.classList.contains("is-mobile"))).toBe(android);
	});
});
