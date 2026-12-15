jest.mock("obsidian", () => ({
	requestUrl: jest.fn(),
	parseYaml: jest.requireActual("../../../mocks/obsidian").parseYaml,
	normalizePath: jest.fn((path: string) => path.replace(/\\/g, "/").replace(/\/+/g, "/")),
	Notice: jest.fn(),
}));
import { requestUrl, RequestUrlResponse, Notice } from "obsidian";
import * as obsidian from "obsidian";
import {
	buildImportSyncPlan,
	importGoogleKeepNotes,
	importGoogleKeepNotesWithOptions,
	convertOptionsToFeatureFlags,
	processAndSaveNotes,
} from "../../../../src/features/keep/sync";
import { handleDuplicateNotes } from "../../../../src/features/keep/domain/compare";
import KeepSidianPlugin from "main";
import { NoteImportOptions } from "ui/modals/NoteImportOptionsModal";
import * as noteModule from "../../../../src/features/keep/domain/note";
import * as compareModule from "../../../../src/features/keep/domain/compare";
import * as syncModule from "../../../../src/features/keep/sync";
import * as loggingModule from "@app/logging";
import * as pathsModule from "@services/paths";
import * as attachmentsModule from "../../../../src/features/keep/io/attachments";
import { parseResponse } from "../../../../src/integrations/server/keepApi";
import { NetworkError } from "@services/errors";
import * as enrichmentModule from "../../../../src/features/keep/enrichment/reuse";

// Mock the external modules
jest.mock("../../../../src/features/keep/domain/compare");
jest.mock("main");

describe("Google Keep Import Functions", () => {
	let mockPlugin: jest.Mocked<KeepSidianPlugin>;
	let getVaultConfigMock: jest.Mock;
	let setVaultConfigMock: jest.Mock;

	beforeEach(() => {
		jest.restoreAllMocks();
		// Reset all mocks before each test
		jest.clearAllMocks();
		(obsidian.normalizePath as jest.Mock).mockImplementation((path: string) =>
			path.replace(/\\/g, "/").replace(/\/+/g, "/")
		);

		getVaultConfigMock = jest.fn().mockReturnValue(undefined);
		setVaultConfigMock = jest.fn();

		// Setup mock plugin
		mockPlugin = {
			settings: {
				email: "test@example.com",
				token: "test-token",
				saveLocation: "Test Folder",
				saveLocationMode: "custom",
				noteFileNamePattern: "{title}",
				keepSidianLastSuccessfulSyncDate: null,
				frontmatterPascalCaseFixApplied: false,
				embedImportedImages: false,
			},
			app: {
				metadataCache: { getTags: jest.fn(() => ({})) },
				vault: {
					getMarkdownFiles: jest.fn(() => []),
					getConfig: getVaultConfigMock,
					setConfig: setVaultConfigMock,
					adapter: {
						exists: jest.fn().mockImplementation(() => Promise.resolve(false)),
						list: jest.fn().mockResolvedValue({ files: [], folders: [] }),
						write: jest.fn(),
						writeBinary: jest.fn(),
						read: jest.fn(),
					},
					createFolder: jest.fn(),
				},
			},
			saveSettings: jest.fn().mockResolvedValue(undefined),
		} as unknown as jest.Mocked<KeepSidianPlugin>;

		// Mock requestUrl default success response
		(requestUrl as jest.Mock).mockResolvedValue({
			status: 200,
			headers: {},
			arrayBuffer: new ArrayBuffer(0),
			json: () => ({ notes: [] }),
			text: '{"notes": []}',
		} as RequestUrlResponse);
	});

	describe("importGoogleKeepNotes", () => {
		it("should successfully import notes", async () => {
			await expect(importGoogleKeepNotes(mockPlugin)).resolves.toBe(0);
			expect(requestUrl).toHaveBeenCalled();
			expect(Notice).toHaveBeenCalledWith("Imported notes from Google Keep.");
		});

		it("should handle errors during import", async () => {
			(requestUrl as jest.Mock).mockRejectedValue(new Error("Network error"));
			await expect(importGoogleKeepNotes(mockPlugin)).rejects.toThrow("Network error");
			expect(Notice).toHaveBeenCalledWith("Could not import notes.");
			expect(mockPlugin.settings.keepSidianLastSuccessfulSyncDate).toBeNull();
			expect(setVaultConfigMock).not.toHaveBeenCalled();
		});

		it("uses last successful sync date from settings to filter requests", async () => {
			mockPlugin.settings.keepSidianLastSuccessfulSyncDate = "2024-01-01T00:00:00.000Z";

			await importGoogleKeepNotes(mockPlugin);

			const [[requestParams]] = (requestUrl as jest.Mock).mock.calls;
			expect(requestParams.url).toContain("changed_gt=2024-01-01T00%3A00%3A00.000Z");
			expect(requestParams.url).not.toContain("created_gt=");
			expect(requestParams.url).not.toContain("updated_gt=");
		});

		it("uses vault config when settings sync date is unavailable", async () => {
			mockPlugin.settings.keepSidianLastSuccessfulSyncDate = null;
			getVaultConfigMock.mockReturnValue("2024-02-02T00:00:00.000Z");

			await importGoogleKeepNotes(mockPlugin);

			const [[requestParams]] = (requestUrl as jest.Mock).mock.calls;
			expect(requestParams.url).toContain("changed_gt=2024-02-02T00%3A00%3A00.000Z");
			expect(requestParams.url).not.toContain("created_gt=");
			expect(requestParams.url).not.toContain("updated_gt=");
		});

		it("omits the lower bound but retains the sync-start end for all dates", async () => {
			mockPlugin.settings.keepSidianLastSuccessfulSyncDate = "2024-01-01T00:00:00.000Z";
			jest.spyOn(Date, "now").mockReturnValue(Date.parse("2024-06-01T12:00:00.000Z"));

			await importGoogleKeepNotes(mockPlugin, undefined, { kind: "all" });

			const [[requestParams]] = (requestUrl as jest.Mock).mock.calls;
			expect(requestParams.url).not.toContain("changed_gt=");
			expect(requestParams.url).not.toContain("created_gt=");
			expect(requestParams.url).not.toContain("updated_gt=");
			const query = new URL(requestParams.url).searchParams;
			expect(query.get("created_lt")).toBe("2024-06-01T12:00:00.000Z");
			expect(query.get("updated_lt")).toBe(query.get("created_lt"));
		});

		it("uses a one-off custom sync range without advancing the automatic checkpoint", async () => {
			mockPlugin.settings.keepSidianLastSuccessfulSyncDate = "2024-05-01T00:00:00.000Z";
			await importGoogleKeepNotes(mockPlugin, undefined, {
				kind: "custom-since",
				since: "2024-03-15T14:30:00.000Z",
				until: "2024-04-01T00:00:00.000Z",
			});

			const [[requestParams]] = (requestUrl as jest.Mock).mock.calls;
			const query = new URL(requestParams.url).searchParams;
			expect(query.get("changed_gt")).toBe("2024-03-15T14:30:00.000Z");
			expect(query.get("created_lt")).toBe("2024-04-01T00:00:00.000Z");
			expect(query.get("updated_lt")).toBe(query.get("created_lt"));
			expect(mockPlugin.settings.keepSidianLastSuccessfulSyncDate).toBe("2024-05-01T00:00:00.000Z");
			expect(setVaultConfigMock).not.toHaveBeenCalled();
		});

		it("treats last-sync scope as all-notes when there is no saved sync date", async () => {
			mockPlugin.settings.keepSidianLastSuccessfulSyncDate = null;
			getVaultConfigMock.mockReturnValue(undefined);

			await importGoogleKeepNotes(mockPlugin, undefined, { kind: "last-sync" });

			const [[requestParams]] = (requestUrl as jest.Mock).mock.calls;
			expect(requestParams.url).not.toContain("changed_gt=");
		});

		it("persists a checkpoint just before the exclusive end even for an empty import", async () => {
			jest.useFakeTimers().setSystemTime(new Date("2024-03-03T12:34:56.000Z"));

			try {
				await importGoogleKeepNotes(mockPlugin);

				const expected = "2024-03-03T12:34:55.999Z";
				expect(mockPlugin.settings.keepSidianLastSuccessfulSyncDate).toBe(expected);
				expect(setVaultConfigMock).toHaveBeenCalledWith("KeepSidianLastSuccessfulSyncDate", expected);
			} finally {
				jest.useRealTimers();
			}
		});

		it("preserves the initial end and checkpoint throughout cursor pagination", async () => {
			(handleDuplicateNotes as jest.Mock).mockResolvedValue("create");
			const startedAt = Date.parse("2024-06-01T12:00:00.000Z");
			const now = jest.spyOn(Date, "now").mockReturnValue(startedAt);
			const setTotalNotes = jest.fn(() => now.mockReturnValue(startedAt + 300_000));
			const firstPage = {
				notes: [{ title: "First page note", text: "body-1" }],
				total_notes: 2,
				next_cursor: "cursor-1",
			};
			const secondPage = {
				notes: [{ title: "Second page note", text: "body-2" }],
				total_notes: 2,
			};

			(requestUrl as jest.Mock)
				.mockResolvedValueOnce({
					status: 200,
					headers: {},
					arrayBuffer: new ArrayBuffer(0),
					json: () => firstPage,
					text: JSON.stringify(firstPage),
				} as RequestUrlResponse)
				.mockResolvedValueOnce({
					status: 200,
					headers: {},
					arrayBuffer: new ArrayBuffer(0),
					json: () => secondPage,
					text: JSON.stringify(secondPage),
				} as RequestUrlResponse);

			await importGoogleKeepNotes(mockPlugin, { setTotalNotes });

			expect(requestUrl).toHaveBeenCalledTimes(2);
			const firstRequest = (requestUrl as jest.Mock).mock.calls[0][0];
			const secondRequest = (requestUrl as jest.Mock).mock.calls[1][0];
			expect(firstRequest.url).toContain("offset=0");
			expect(secondRequest.url).toContain("cursor=cursor-1");
			expect(secondRequest.url).not.toContain("offset=");
			for (const request of [firstRequest, secondRequest]) {
				const query = new URL(request.url).searchParams;
				expect(query.get("created_lt")).toBe(new Date(startedAt).toISOString());
				expect(query.get("updated_lt")).toBe(new Date(startedAt).toISOString());
			}
			expect(mockPlugin.settings.keepSidianLastSuccessfulSyncDate).toBe(new Date(startedAt - 1).toISOString());
			expect(setTotalNotes).toHaveBeenCalledTimes(1);
			expect(setTotalNotes).toHaveBeenCalledWith(2);
		});

		it("uses the larger sync page size for fetches", async () => {
			await importGoogleKeepNotes(mockPlugin);

			const [[requestParams]] = (requestUrl as jest.Mock).mock.calls;
			expect(requestParams.url).toContain("limit=100");
		});

		it("retries after a rate-limited fetch response with identical date bounds", async () => {
			jest.useFakeTimers();
			const emptyPage = { notes: [] };

			(requestUrl as jest.Mock)
				.mockRejectedValueOnce(new NetworkError("Too many requests", 429))
				.mockResolvedValueOnce({
					status: 200,
					headers: {},
					arrayBuffer: new ArrayBuffer(0),
					json: () => emptyPage,
					text: JSON.stringify(emptyPage),
				} as RequestUrlResponse);

			try {
				const importPromise = importGoogleKeepNotes(mockPlugin);
				await jest.advanceTimersByTimeAsync(3_000);
				await expect(importPromise).resolves.toBe(0);
				expect(requestUrl).toHaveBeenCalledTimes(2);
				expect((requestUrl as jest.Mock).mock.calls[1][0].url).toBe((requestUrl as jest.Mock).mock.calls[0][0].url);
			} finally {
				jest.useRealTimers();
			}
		});
	});

	describe("importGoogleKeepNotesWithOptions", () => {
		const mockOptions: NoteImportOptions = {
			includeNotesTerms: ["important"],
			excludeNotesTerms: ["draft"],
			includeColors: [],
			pinnedStatus: "all",
			archivedStatus: "active-only",
			updateTitle: true,
			suggestTags: true,
			maxTags: 3,
			limitToExistingTags: true,
			tagPrefix: "auto-",
		};

		it("should import notes with premium features and both date bounds", async () => {
			await importGoogleKeepNotesWithOptions(mockPlugin, mockOptions, undefined, {
				kind: "custom-since",
				since: "2024-03-01T00:00:00.000Z",
				until: "2024-04-01T00:00:00.000Z",
			});
			expect(requestUrl).toHaveBeenCalledWith(
				expect.objectContaining({
					url: expect.stringContaining("/premium"),
					method: "POST",
				})
			);
			const query = new URL((requestUrl as jest.Mock).mock.calls[0][0].url).searchParams;
			expect(query.get("changed_gt")).toBe("2024-03-01T00:00:00.000Z");
			expect(query.get("created_lt")).toBe("2024-04-01T00:00:00.000Z");
			expect(query.get("updated_lt")).toBe("2024-04-01T00:00:00.000Z");
			expect(setVaultConfigMock).not.toHaveBeenCalled();
		});

		it("sends a configured supporter key with premium requests", async () => {
			mockPlugin.settings.supporterKeyConfigured = true;
			mockPlugin.settings.supporterKey = "ABCD-EFGH-IJKL-MN12";

			await importGoogleKeepNotesWithOptions(mockPlugin, mockOptions);

			expect(requestUrl).toHaveBeenCalledWith(
				expect.objectContaining({
					url: expect.stringContaining("/premium"),
					method: "POST",
					throw: false,
					headers: expect.objectContaining({
						"X-User-Email": "test@example.com",
						"X-Supporter-Key": "ABCD-EFGH-IJKL-MN12",
						Authorization: "Bearer test-token",
					}),
				})
			);
		});

		it("should handle errors with premium features", async () => {
			(requestUrl as jest.Mock).mockRejectedValue(new Error("Premium feature error"));
			await expect(importGoogleKeepNotesWithOptions(mockPlugin, mockOptions)).rejects.toThrow("Premium feature error");
			expect(Notice).toHaveBeenCalledWith("Could not import notes.");
		});
	});

	describe("AI suggestion transport and persistence", () => {
		it("reports warnings created during selected enrichment in the final notice and run count", async () => {
			const onEnrichmentWarning = jest.fn();
			const note = { title: "Original", text: "Body", enrichment_requested: { suggest_title: {} } };
			jest.spyOn(enrichmentModule, "enrichImportNotes").mockResolvedValue([{ ...note, processing_warnings: ["local_enrichment_uncertain"] }]);
			jest.spyOn(loggingModule, "logSync").mockResolvedValue(undefined);
			(handleDuplicateNotes as jest.Mock).mockResolvedValue("create");
			await syncModule.importSelectedGoogleKeepNotes(mockPlugin, [note], { onEnrichmentWarning });
			expect(onEnrichmentWarning).toHaveBeenCalledTimes(1);
			expect(Notice).toHaveBeenCalledWith(expect.stringContaining("AI suggestions unavailable for 1 note."), 10_000);
			expect(Notice).not.toHaveBeenCalledWith("Imported notes from Google Keep.");
			expect(loggingModule.logSync).toHaveBeenCalledWith(mockPlugin, expect.stringContaining("AI suggestions unavailable"));
		});

		it("preserves tags and warnings through validated API parsing", () => {
			const payload = {
				notes: [{ title: "Proposed", tags: ["auto-work"], processing_warnings: ["suggest_tags_failed"] }],
			};
			const parsed = parseResponse({ json: payload } as RequestUrlResponse);
			expect(parsed.notes[0]).toEqual(payload.notes[0]);
		});

		it("adds a review action for tags on an otherwise identical note, then saves only metadata", async () => {
			const note = { title: "Same", text: "Body", tags: ["auto-work"] };
			const old = "---\ntags: [manual]\nKeepSidianLastSyncedDate: unchanged\n---\nBody  \n";
			mockPlugin.app.vault.adapter.read = jest.fn().mockResolvedValue(old);
			mockPlugin.app.vault.adapter.stat = jest.fn().mockResolvedValue({ ctime: 1, mtime: 2 });
			(handleDuplicateNotes as jest.Mock).mockResolvedValue("skip");
			(requestUrl as jest.Mock).mockResolvedValue({
				status: 200,
				json: { notes: [note], total_notes: 1 },
				headers: {},
			});
			const built = await buildImportSyncPlan(mockPlugin);
			expect(built.plan.entries[0]).toEqual(expect.objectContaining({ label: "Add tags", selectable: true }));
			mockPlugin.app.vault.adapter.exists = jest.fn().mockResolvedValue(true);
			mockPlugin.app.vault.adapter.list = jest.fn().mockResolvedValue({ files: ["Test Folder/Same.md"], folders: [] });
			await processAndSaveNotes(mockPlugin, [note]);
			expect(mockPlugin.app.vault.adapter.write).toHaveBeenCalledWith(
				expect.any(String),
				old.replace("tags: [manual]", 'tags: ["manual","auto-work"]'),
				{ ctime: 1, mtime: 2 }
			);
		});

		it("shows suggestion failures in the review and a notice", async () => {
			const note = { title: "Original", text: "Body", processing_warnings: ["suggest_title_failed"] };
			(requestUrl as jest.Mock).mockResolvedValue({
				status: 200,
				json: { notes: [note], total_notes: 1 },
				headers: {},
			});
			(handleDuplicateNotes as jest.Mock).mockResolvedValue("create");
			jest.spyOn(loggingModule, "logSync").mockResolvedValue(undefined);
			const built = await buildImportSyncPlan(mockPlugin);
			expect(built.plan.entries[0].meta?.detail).toContain("AI suggestions failed");
			expect(Notice).toHaveBeenCalledWith(expect.stringContaining("AI suggestions failed for 1 note."), 10_000);
		});

		it("serializes vault-wide restrictions including an empty permitted set", async () => {
			const options = { suggestTags: true, limitToExistingTags: true };
			const getTags = jest.fn().mockReturnValue({});
			Object.assign(mockPlugin.app, { metadataCache: { getTags } });
			await importGoogleKeepNotesWithOptions(mockPlugin, options);
			expect(getTags).toHaveBeenCalledTimes(1);
			getTags.mockClear();
			await importGoogleKeepNotesWithOptions(mockPlugin, { ...options, suggestTags: false });
			await buildImportSyncPlan(mockPlugin, { ...options, limitToExistingTags: false });
			expect(getTags).not.toHaveBeenCalled();
			expect(mockPlugin.app.vault.getMarkdownFiles).not.toHaveBeenCalled();
			for (const metadataCache of [{}, { getTags: () => null }, { getTags: () => ({ "#work": "bad" }) }]) {
				Object.assign(mockPlugin.app, { metadataCache });
				jest.mocked(requestUrl).mockClear();
				await expect(buildImportSyncPlan(mockPlugin, options)).rejects.toThrow("vault tag");
				await expect(importGoogleKeepNotesWithOptions(mockPlugin, options)).rejects.toThrow("vault tag");
				expect(requestUrl).not.toHaveBeenCalled();
			}
			expect(convertOptionsToFeatureFlags(options, ["work", "project"]).suggest_tags?.restrict_tags).toEqual([
				"work",
				"project",
			]);
			expect(convertOptionsToFeatureFlags(options, []).suggest_tags?.restrict_tags).toEqual([]);
		});
	});

	describe("buildImportSyncPlan", () => {
		it("builds actionable and informational review rows", async () => {
			const response = {
				notes: [
					{ title: "Create note", text: "body-1" },
					{ title: "Skip note", text: "body-2" },
				],
			};
			(requestUrl as jest.Mock)
				.mockResolvedValueOnce({
					status: 200,
					headers: {},
					arrayBuffer: new ArrayBuffer(0),
					json: () => response,
					text: JSON.stringify(response),
				} as RequestUrlResponse)
				.mockResolvedValueOnce({
					status: 200,
					headers: {},
					arrayBuffer: new ArrayBuffer(0),
					json: () => ({ notes: [] }),
					text: JSON.stringify({ notes: [] }),
				} as RequestUrlResponse);
			(handleDuplicateNotes as jest.Mock).mockResolvedValueOnce("create").mockResolvedValueOnce("skip");

			const builtPlan = await buildImportSyncPlan(mockPlugin);

			expect(builtPlan.plan.entries).toEqual([
				expect.objectContaining({
					label: "Create",
					selectable: true,
					selectionLocked: false,
				}),
				expect.objectContaining({
					label: "Skipped: identical",
					selectable: false,
				}),
			]);
		});

		it("locks actionable review rows for non-supporters", async () => {
			const response = {
				notes: [{ title: "Create note", text: "body-1" }],
			};
			(requestUrl as jest.Mock)
				.mockResolvedValueOnce({
					status: 200,
					headers: {},
					arrayBuffer: new ArrayBuffer(0),
					json: () => response,
					text: JSON.stringify(response),
				} as RequestUrlResponse)
				.mockResolvedValueOnce({
					status: 200,
					headers: {},
					arrayBuffer: new ArrayBuffer(0),
					json: () => ({ notes: [] }),
					text: JSON.stringify({ notes: [] }),
				} as RequestUrlResponse);
			(handleDuplicateNotes as jest.Mock).mockResolvedValueOnce("overwrite");

			const builtPlan = await buildImportSyncPlan(mockPlugin, undefined, false, "Available to project supporters");

			expect(builtPlan.plan.entries[0]).toEqual(
				expect.objectContaining({
					label: "Overwrite",
					selectionLocked: true,
					selectionLockedReason: "Available to project supporters",
				})
			);
		});

		it("uses a custom download scope when building the review plan", async () => {
			const response = {
				notes: [{ title: "Create note", text: "body-1" }],
			};
			(requestUrl as jest.Mock)
				.mockResolvedValueOnce({
					status: 200,
					headers: {},
					arrayBuffer: new ArrayBuffer(0),
					json: () => response,
					text: JSON.stringify(response),
				} as RequestUrlResponse)
				.mockResolvedValueOnce({
					status: 200,
					headers: {},
					arrayBuffer: new ArrayBuffer(0),
					json: () => ({ notes: [] }),
					text: JSON.stringify({ notes: [] }),
				} as RequestUrlResponse);
			(handleDuplicateNotes as jest.Mock).mockResolvedValueOnce("create");

			await buildImportSyncPlan(mockPlugin, undefined, true, undefined, undefined, {
				kind: "custom-since",
				since: "2024-04-01T08:45:00.000Z",
			});

			const [[requestParams]] = (requestUrl as jest.Mock).mock.calls;
			expect(requestParams.url).toContain("changed_gt=2024-04-01T08%3A45%3A00.000Z");
		});

		it("scopes duplicate lookup to saveLocation when building the review plan", async () => {
			const response = {
				notes: [{ title: "Create note", text: "body-1" }],
			};
			(mockPlugin.app.vault.adapter.list as jest.Mock).mockImplementation(async (path: string) => {
				if (path === "Test Folder") {
					return { files: [], folders: [] };
				}
				throw new Error(`Unexpected duplicate lookup scope: ${path}`);
			});
			(requestUrl as jest.Mock)
				.mockResolvedValueOnce({
					status: 200,
					headers: {},
					arrayBuffer: new ArrayBuffer(0),
					json: () => response,
					text: JSON.stringify(response),
				} as RequestUrlResponse)
				.mockResolvedValueOnce({
					status: 200,
					headers: {},
					arrayBuffer: new ArrayBuffer(0),
					json: () => ({ notes: [] }),
					text: JSON.stringify({ notes: [] }),
				} as RequestUrlResponse);
			(handleDuplicateNotes as jest.Mock).mockResolvedValueOnce("create");

			await buildImportSyncPlan(mockPlugin);

			expect(mockPlugin.app.vault.adapter.list).toHaveBeenCalledWith("Test Folder");
		});
	});

	describe("convertOptionsToFeatureFlags", () => {
		it("should convert all options correctly", () => {
			const options: NoteImportOptions = {
				includeNotesTerms: ["term1", "term2"],
				excludeNotesTerms: ["exclude1"],
				includeColors: ["YELLOW", "BLUE"],
				pinnedStatus: "pinned",
				archivedStatus: "all",
				updateTitle: true,
				suggestTags: true,
				maxTags: 10,
				limitToExistingTags: true,
				tagPrefix: "tag-",
			};
			const featureFlags = convertOptionsToFeatureFlags(options);
			expect(featureFlags).toEqual({
				filter_notes: { terms: ["term1", "term2"] },
				skip_notes: { terms: ["exclude1"] },
				keep_state_filter: {
					colors: ["YELLOW", "BLUE"],
					pinned: "pinned",
					archived: "all",
				},
				suggest_title: {},
				suggest_tags: {
					max_tags: 10,
					restrict_tags: true,
					prefix: "tag-",
				},
			});
		});

		it("should handle empty options", () => {
			const options: NoteImportOptions = {};
			const flags = convertOptionsToFeatureFlags(options);
			expect(flags).toEqual({});
		});

		it("should handle partial options", () => {
			const options: NoteImportOptions = {
				updateTitle: true,
			};
			const featureFlags = convertOptionsToFeatureFlags(options);
			expect(featureFlags).toEqual({
				suggest_title: {},
			});
		});

		it("omits keep-state filters when options are at their defaults", () => {
			const options: NoteImportOptions = {
				includeColors: [],
				pinnedStatus: "all",
				archivedStatus: "active-only",
			};

			expect(convertOptionsToFeatureFlags(options)).toEqual({});
		});
	});

	describe("processAndSaveNotes", () => {
		const mockNotes = [
			{
				title: "Test Note",
				textContent: "Test content",
				labels: ["test"],
				color: "WHITE",
				isArchived: false,
				isPinned: false,
				isTrashed: false,
				lastModified: new Date().toISOString(),
			},
		];

		it("should create folders if they don't exist", async () => {
			await processAndSaveNotes(mockPlugin, mockNotes);

			expect(mockPlugin.app.vault.adapter.exists).toHaveBeenCalledWith("Test Folder");
			expect(mockPlugin.app.vault.adapter.exists).toHaveBeenCalledWith("Test Folder/media");
			// saveLocation and media folder; logging may also ensure parent exists
			const createFolderMock = mockPlugin.app.vault.createFolder as unknown as jest.Mock<Promise<void>, [string]>;
			expect(createFolderMock.mock.calls.length).toBeGreaterThanOrEqual(2);
		});

		it("should process each note", async () => {
			(handleDuplicateNotes as jest.Mock).mockResolvedValue("create");

			await processAndSaveNotes(mockPlugin, mockNotes);

			expect(mockPlugin.app.vault.adapter.write).toHaveBeenCalled();
		});

		it("reuses ensured parent folders during note writes instead of re-checking them", async () => {
			jest.spyOn(loggingModule, "logSync").mockResolvedValue(undefined);
			jest.spyOn(loggingModule, "flushLogSync").mockResolvedValue(undefined);
			const ensureFolderSpy = jest.spyOn(pathsModule, "ensureFolder");

			await processAndSaveNotes(mockPlugin, mockNotes);

			expect(ensureFolderSpy).toHaveBeenCalledTimes(2);
			expect(ensureFolderSpy.mock.calls.map(([, path]) => path)).toEqual(["Test Folder", "Test Folder/media"]);
		});

		it("reuses ensured media folders for attachment notes", async () => {
			const noteWithAttachment = [
				{
					...mockNotes[0],
					blob_urls: ["https://example.com/blob-1"],
				},
			];
			jest.spyOn(loggingModule, "logSync").mockResolvedValue(undefined);
			jest.spyOn(loggingModule, "flushLogSync").mockResolvedValue(undefined);
			jest.spyOn(attachmentsModule, "processAttachments").mockResolvedValue({
				downloaded: 1,
				skippedIdentical: 0,
				failures: [],
				totalDurationMs: 0,
				fetchDurationMs: 0,
				compareDurationMs: 0,
				writeDurationMs: 0,
				fileNames: ["blob-1.png"],
			});
			const ensureFolderSpy = jest.spyOn(pathsModule, "ensureFolder");

			await processAndSaveNotes(mockPlugin, noteWithAttachment);

			expect(ensureFolderSpy).toHaveBeenCalledTimes(2);
			expect(ensureFolderSpy.mock.calls.map(([, path]) => path)).toEqual(["Test Folder", "Test Folder/media"]);
		});

		it("continues the note batch and reports attachment warnings to the caller", async () => {
			const notesWithWarning = [
				{
					...mockNotes[0],
					title: "Attachment note",
					blob_urls: ["/keep/media/note-1/blob-1"],
				},
				{
					...mockNotes[0],
					title: "Later note",
				},
			];
			const reportProgress = jest.fn();
			const onAttachmentWarning = jest.fn();
			jest.spyOn(loggingModule, "logSync").mockResolvedValue(undefined);
			jest.spyOn(attachmentsModule, "processAttachments").mockResolvedValue({
				downloaded: 0,
				skippedIdentical: 0,
				failures: [
					{
						url: "/keep/media/note-1/blob-1",
						message: "Google Keep attachment not found",
						status: 404,
					},
				],
				totalDurationMs: 0,
				fetchDurationMs: 0,
				compareDurationMs: 0,
				writeDurationMs: 0,
				fileNames: [],
			});

			await processAndSaveNotes(mockPlugin, notesWithWarning, {
				reportProgress,
				onAttachmentWarning,
			});

			expect(reportProgress).toHaveBeenCalledTimes(2);
			expect(onAttachmentWarning).toHaveBeenCalledWith({
				noteTitle: "Attachment note",
				notePath: "Test Folder/Attachment note.md",
				url: "/keep/media/note-1/blob-1",
				message: "Google Keep attachment not found",
				status: 404,
			});
			expect(loggingModule.logSync).toHaveBeenCalledWith(
				mockPlugin,
				expect.stringContaining("attachment warning (404): Google Keep attachment not found"),
				expect.anything()
			);
		});
	});

	describe("processAndSaveNote", () => {
		const note: noteModule.PreNormalizedNote = {
			title: "Note 1",
			text: "Content 1",
			frontmatterDict: {},
		};
		const normalizedNote: noteModule.NormalizedNote = {
			title: "Note 1",
			text: "Content 1",
			frontmatterDict: {},
			created: null,
			updated: null,
			color: null,
			pinned: false,
			frontmatter: "",
			archived: false,
			trashed: false,
			labels: [],
			blobs: [],
			blob_urls: [],
			blob_names: [],
			media: [],
			header: "",
			textWithoutFrontmatter: "Content 1",
		};

		it("should save notes without a title instead of silently skipping them", async () => {
			const normalizedWithoutTitle: noteModule.NormalizedNote = {
				...normalizedNote,
				title: "",
				text: "",
			};
			jest.spyOn(noteModule, "normalizeNote").mockReturnValue(normalizedWithoutTitle);
			jest.spyOn(compareModule, "handleDuplicateNotes").mockResolvedValue("create");
			jest.spyOn(pathsModule, "ensureParentFolderForFile").mockResolvedValue(undefined);

			await syncModule.processAndSaveNote(mockPlugin, note, mockPlugin.settings.saveLocation);

			expect(compareModule.handleDuplicateNotes).toHaveBeenCalled();
			expect(mockPlugin.app.vault.adapter.write).toHaveBeenCalledWith(
				"Test Folder/Untitled KeepSidian Note.md",
				expect.stringContaining('KeepSidianUntitledFileName: "Untitled KeepSidian Note.md"')
			);
		});

		it("should process and save note without duplicates or attachments", async () => {
			jest.spyOn(noteModule, "normalizeNote").mockReturnValue(normalizedNote);
			jest.spyOn(compareModule, "handleDuplicateNotes").mockResolvedValue("create");
			jest.spyOn(mockPlugin.app.vault.adapter, "write").mockResolvedValue(undefined);
			jest.spyOn(Date.prototype, "toISOString").mockReturnValue("2023-01-01T00:00:00.000Z");
			jest.spyOn(obsidian, "normalizePath").mockReturnValue(`${mockPlugin.settings.saveLocation}/${note.title}.md`);
			const ensureParentSpy = jest.spyOn(pathsModule, "ensureParentFolderForFile").mockResolvedValue(undefined);
			await syncModule.processAndSaveNote(mockPlugin, note, mockPlugin.settings.saveLocation);

			expect(noteModule.normalizeNote).toHaveBeenCalledWith(note);
			expect(compareModule.handleDuplicateNotes).toHaveBeenCalledWith(
				mockPlugin.settings.saveLocation,
				normalizedNote,
				mockPlugin.app,
				`${mockPlugin.settings.saveLocation}/${note.title}.md`,
				undefined,
				expect.any(Function)
			);
			expect(mockPlugin.app.vault.adapter.read).not.toHaveBeenCalled();
			expect(ensureParentSpy).toHaveBeenCalledWith(
				mockPlugin.app,
				`${mockPlugin.settings.saveLocation}/${note.title}.md`
			);
			expect(mockPlugin.app.vault.adapter.write).toHaveBeenCalledWith(
				`${mockPlugin.settings.saveLocation}/${note.title}.md`,
				expect.any(String)
			);
			ensureParentSpy.mockRestore();
		});

		it("fast-paths create when the scoped index shows no matching file", async () => {
			jest.spyOn(noteModule, "normalizeNote").mockReturnValue(normalizedNote);
			const duplicateSpy = jest.spyOn(compareModule, "handleDuplicateNotes").mockResolvedValue("create");
			const ensureParentSpy = jest.spyOn(pathsModule, "ensureParentFolderForFile").mockResolvedValue(undefined);

			await syncModule.processAndSaveNote(mockPlugin, note, mockPlugin.settings.saveLocation, normalizedNote, {
				existingPaths: new Set(),
				pathByKeepUrl: new Map(),
			});

			expect(duplicateSpy).not.toHaveBeenCalled();
			expect(mockPlugin.app.vault.adapter.exists).toHaveBeenCalledWith("Test Folder/Note 1.md");
			expect(ensureParentSpy).toHaveBeenCalledWith(
				mockPlugin.app,
				`${mockPlugin.settings.saveLocation}/${note.title}.md`
			);
			expect(mockPlugin.app.vault.adapter.write).toHaveBeenCalledWith(
				`${mockPlugin.settings.saveLocation}/${note.title}.md`,
				expect.any(String)
			);
			ensureParentSpy.mockRestore();
		});

		it("resolves note paths from save-location and filename patterns", async () => {
			mockPlugin.settings.saveLocation = "KeepSidian/{note.year}/{note.month}";
			mockPlugin.settings.noteFileNamePattern = "{note.date}-{title}";
			const datedNote: noteModule.NormalizedNote = {
				...normalizedNote,
				created: new Date("2024-03-20T14:30:45.000Z"),
			};

			jest.spyOn(noteModule, "normalizeNote").mockReturnValue(datedNote);
			jest.spyOn(compareModule, "handleDuplicateNotes").mockResolvedValue("create");
			const ensureParentSpy = jest.spyOn(pathsModule, "ensureParentFolderForFile").mockResolvedValue(undefined);

			await syncModule.processAndSaveNote(mockPlugin, note, mockPlugin.settings.saveLocation);

			expect(ensureParentSpy).toHaveBeenCalledWith(mockPlugin.app, "KeepSidian/2024/03/2024-03-20-Note 1.md");
			expect(mockPlugin.app.vault.adapter.write).toHaveBeenCalledWith(
				"KeepSidian/2024/03/2024-03-20-Note 1.md",
				expect.any(String)
			);
			ensureParentSpy.mockRestore();
		});

		it("should skip note if duplicate action is skip", async () => {
			jest.spyOn(noteModule, "normalizeNote").mockReturnValue(normalizedNote);
			jest.spyOn(compareModule, "handleDuplicateNotes").mockResolvedValue("skip");

			await syncModule.processAndSaveNote(mockPlugin, note, mockPlugin.settings.saveLocation);

			const expectedNotePath = `${mockPlugin.settings.saveLocation}/${note.title}.md`;
			// No write to note file when skipped; logging may still write to log file
			expect((mockPlugin.app.vault.adapter.write as jest.Mock).mock.calls.some((c) => c[0] === expectedNotePath)).toBe(
				false
			);
		});

		it("should merge note file if duplicate action is merge and merge succeeds", async () => {
			const existingContent = `---\nExisting: true\n---\nLine 1`;
			const incomingNote: noteModule.PreNormalizedNote = {
				title: "Note 1",
				text: "Line 1\nLine 2",
				frontmatterDict: { Incoming: "true" },
			};
			const incomingNormalized: noteModule.NormalizedNote = {
				...normalizedNote,
				text: "Line 1\nLine 2",
				textWithoutFrontmatter: "Line 1\nLine 2",
				frontmatterDict: { Incoming: "true" },
			};

			(mockPlugin.app.vault.adapter.exists as jest.Mock).mockResolvedValueOnce(true);
			jest.spyOn(noteModule, "normalizeNote").mockReturnValue(incomingNormalized);
			jest.spyOn(compareModule, "handleDuplicateNotes").mockResolvedValue("merge");
			jest.spyOn(mockPlugin.app.vault.adapter, "read").mockResolvedValue(existingContent);
			jest.spyOn(Date.prototype, "toISOString").mockReturnValue("2023-01-01T00:00:00.000Z");
			jest
				.spyOn(obsidian, "normalizePath")
				.mockReturnValue(`${mockPlugin.settings.saveLocation}/${incomingNote.title}.md`);

			await syncModule.processAndSaveNote(mockPlugin, incomingNote, mockPlugin.settings.saveLocation);

			const expectedFilePath = `${mockPlugin.settings.saveLocation}/${incomingNote.title}.md`;
			const expectedContent = `---\nExisting: true\nKeepSidianLastSyncedDate: 2023-01-01T00:00:00.000Z\nKeepSidianPendingUpload: true\n---\nLine 1\nLine 2`;
			expect(mockPlugin.app.vault.adapter.write).toHaveBeenCalledWith(expectedFilePath, expectedContent);
		});

		it("should rename note file if merge has conflicts", async () => {
			const existingContent = `---\nExisting: true\n---\nLine 1\nLine A`;
			const incomingNote: noteModule.PreNormalizedNote = {
				title: "Note 1",
				text: "Line 1\nLine B",
				frontmatterDict: { Incoming: "true" },
			};
			const incomingNormalized: noteModule.NormalizedNote = {
				...normalizedNote,
				text: "Line 1\nLine B",
				frontmatterDict: { Incoming: "true" },
			};

			(mockPlugin.app.vault.adapter.exists as jest.Mock).mockResolvedValueOnce(true);
			jest.spyOn(noteModule, "normalizeNote").mockReturnValue(incomingNormalized);
			jest.spyOn(compareModule, "handleDuplicateNotes").mockResolvedValue("merge");
			jest.spyOn(mockPlugin.app.vault.adapter, "read").mockResolvedValue(existingContent);
			jest.spyOn(Date.prototype, "toISOString").mockReturnValue("2023-01-01T00:00:00.000Z");
			jest
				.spyOn(obsidian, "normalizePath")
				.mockReturnValue(`${mockPlugin.settings.saveLocation}/${incomingNote.title}.md`);

			await syncModule.processAndSaveNote(mockPlugin, incomingNote, mockPlugin.settings.saveLocation);

			// The queued exists(true) represents an occupied first candidate; keep it and allocate -2.
			const expectedFilePath = `${mockPlugin.settings.saveLocation}/${incomingNote.title}-conflict-2023-01-01T00-00-00.000Z-2.md`;
			expect(mockPlugin.app.vault.adapter.write).toHaveBeenCalledWith(expectedFilePath, expect.any(String));
		});

		it("should process attachments if present", async () => {
			const preNormalizedNote: noteModule.PreNormalizedNote = {
				title: "Note 1",
				text: "Content 1",
				frontmatterDict: {},
				blob_urls: ["http://example.com/blob1", "http://example.com/blob2"],
			};
			const normalizedNoteWithAttachments = {
				...normalizedNote,
				blob_urls: ["http://example.com/blob1", "http://example.com/blob2"],
			};

			jest.spyOn(noteModule, "normalizeNote").mockReturnValue(normalizedNoteWithAttachments);
			jest.spyOn(compareModule, "handleDuplicateNotes").mockResolvedValue("overwrite");
			(mockPlugin.app.vault.adapter.read as jest.Mock).mockResolvedValue("---\n---\nOld body");
			const processAttachmentsSpy = jest.spyOn(attachmentsModule, "processAttachments").mockResolvedValue({
				downloaded: 2,
				skippedIdentical: 0,
				failures: [],
				totalDurationMs: 24,
				fetchDurationMs: 12,
				compareDurationMs: 6,
				writeDurationMs: 6,
				fileNames: ["blob1.png", "blob2.jpg"],
			});
			const logSpy = jest.spyOn(loggingModule, "logSync").mockResolvedValue(undefined);

			await syncModule.processAndSaveNote(mockPlugin, preNormalizedNote, mockPlugin.settings.saveLocation);

			expect(processAttachmentsSpy).toHaveBeenCalledWith(
				mockPlugin.app,
				preNormalizedNote.blob_urls,
				mockPlugin.settings.saveLocation,
				normalizedNoteWithAttachments.blob_names,
				{
					email: mockPlugin.settings.email,
					token: mockPlugin.settings.token,
				},
				false,
                expect.objectContaining({checkCancelled:expect.any(Function),onRetry:expect.any(Function)})
			);
			expect(logSpy).toHaveBeenCalledWith(
				mockPlugin,
				expect.stringContaining("downloaded 2 attachments"),
				expect.objectContaining({
					batchKey: "sync:notes",
					batchSize: 50,
				})
			);
			processAttachmentsSpy.mockRestore();
			logSpy.mockRestore();
		});

		it("adds downloaded images to the note when inline display is enabled", async () => {
			mockPlugin.settings.embedImportedImages = true;
			const incomingNote: noteModule.PreNormalizedNote = {
				title: "Note 1",
				text: "Content 1",
				frontmatterDict: {},
				blob_urls: ["http://example.com/blob1", "http://example.com/blob2"],
			};
			const normalizedWithAttachments = {
				...normalizedNote,
				blob_urls: incomingNote.blob_urls as string[],
			};
			jest.spyOn(noteModule, "normalizeNote").mockReturnValue(normalizedWithAttachments);
			jest.spyOn(compareModule, "handleDuplicateNotes").mockResolvedValue("create");
			jest.spyOn(attachmentsModule, "processAttachments").mockResolvedValue({
				downloaded: 2,
				skippedIdentical: 0,
				failures: [],
				totalDurationMs: 0,
				fetchDurationMs: 0,
				compareDurationMs: 0,
				writeDurationMs: 0,
				fileNames: ["photo one.png", "audio.mp3"],
			});
			(mockPlugin.app.vault.adapter.read as jest.Mock).mockResolvedValue(
				"---\nKeepSidianLastSyncedDate: 2026-07-12T19:10:55.015Z\n---\nContent 1"
			);

			await syncModule.processAndSaveNote(mockPlugin, incomingNote, mockPlugin.settings.saveLocation);

			const noteWrites = (mockPlugin.app.vault.adapter.write as jest.Mock).mock.calls.filter(
				([path]) => path === "Test Folder/Note 1.md"
			);
			expect(noteWrites.at(-1)?.[1]).toContain("![[media/photo one.png]]");
			expect(noteWrites.at(-1)?.[1]).not.toContain("audio.mp3");
		});

		it("should download attachments even when note is skipped", async () => {
			const preNormalizedNote: noteModule.PreNormalizedNote = {
				title: "Note 1",
				text: "Content 1",
				frontmatterDict: {},
				blob_urls: ["http://example.com/blob1"],
			};
			const normalizedNoteWithAttachments = {
				...normalizedNote,
				blob_urls: ["http://example.com/blob1"],
			};

			jest.spyOn(noteModule, "normalizeNote").mockReturnValue(normalizedNoteWithAttachments);
			jest.spyOn(compareModule, "handleDuplicateNotes").mockResolvedValue("skip");
			const processAttachmentsSpy = jest.spyOn(attachmentsModule, "processAttachments").mockResolvedValue({
				downloaded: 0,
				skippedIdentical: 1,
				failures: [],
				totalDurationMs: 18,
				fetchDurationMs: 8,
				compareDurationMs: 6,
				writeDurationMs: 4,
				fileNames: ["blob1.png"],
			});
			const logSpy = jest.spyOn(loggingModule, "logSync").mockResolvedValue(undefined);

			await syncModule.processAndSaveNote(mockPlugin, preNormalizedNote, mockPlugin.settings.saveLocation);

			expect(processAttachmentsSpy).toHaveBeenCalledWith(
				mockPlugin.app,
				preNormalizedNote.blob_urls,
				mockPlugin.settings.saveLocation,
				normalizedNoteWithAttachments.blob_names,
				{
					email: mockPlugin.settings.email,
					token: mockPlugin.settings.token,
				},
				false,
                expect.objectContaining({checkCancelled:expect.any(Function),onRetry:expect.any(Function)})
			);
			expect(logSpy).toHaveBeenCalledWith(
				mockPlugin,
				expect.stringContaining("identical (skipped)"),
				expect.objectContaining({
					batchKey: "sync:notes",
					batchSize: 50,
				})
			);
			expect(logSpy).toHaveBeenCalledWith(
				mockPlugin,
				expect.stringContaining("attachments up to date"),
				expect.objectContaining({
					batchKey: "sync:notes",
					batchSize: 50,
				})
			);
			processAttachmentsSpy.mockRestore();
			logSpy.mockRestore();
		});
	});

	describe("parseResponse", () => {
		it("should parse JSON response using json() method", async () => {
			const mockResponse: Partial<RequestUrlResponse> = {
				status: 200,
				headers: {},
				arrayBuffer: new ArrayBuffer(0),
				json: () => ({ notes: ["note1", "note2"] }),
				text: "",
			};

			const result = parseResponse(mockResponse as RequestUrlResponse);
			expect(result).toEqual({ notes: ["note1", "note2"] });
		});

		it("should parse response with json function", () => {
			const response = {
				status: 200,
				headers: {},
				arrayBuffer: new ArrayBuffer(0),
				json: () => ({ notes: [{ title: "Note 1" }] }),
				text: "",
			} satisfies Partial<RequestUrlResponse>;
			const result = parseResponse(response as RequestUrlResponse);
			expect(result).toEqual({ notes: [{ title: "Note 1" }] });
		});

		it("should parse response with text property", () => {
			const response = {
				status: 200,
				headers: {},
				arrayBuffer: new ArrayBuffer(0),
				json: undefined,
				text: JSON.stringify({ notes: [{ title: "Note 1" }] }),
			} satisfies Partial<RequestUrlResponse>;
			const result = parseResponse(response as RequestUrlResponse);
			expect(result).toEqual({ notes: [{ title: "Note 1" }] });
		});

		it("should return response if json and text are not present", () => {
			const response = {
				status: 200,
				headers: {},
				arrayBuffer: new ArrayBuffer(0),
				json: { notes: [{ title: "Note 1" }] },
				text: "",
			} satisfies Partial<RequestUrlResponse>;
			const result = parseResponse(response as RequestUrlResponse);
			expect(result).toEqual(response.json);
		});
	});
});
