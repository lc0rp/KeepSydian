jest.mock("obsidian", () => ({
	...jest.requireActual("obsidian"),
	requireApiVersion: jest.fn(),
}));
jest.mock("@integrations/server/keepDeletions", () => ({
	...jest.requireActual("@integrations/server/keepDeletions"),
	fetchDeletedKeepUrls: jest.fn(),
}));
jest.mock("@app/logging", () => ({ logSync: jest.fn().mockResolvedValue(undefined) }));

import { TFile, requireApiVersion } from "obsidian";
import { deletionScope } from "../../../../src/features/keep/local-deletions/state";
import { t } from "../../../../src/lang/ui";
import { loadedFolder } from "./local-deletions/support";
import { logSync } from "@app/logging";
import type KeepSidianPlugin from "@app/main";
import { buildDeletionPlan, executeReviewedDeletions } from "../../../../src/features/keep/deletions";
import { excludeDeletionUploads } from "../../../../src/features/keep/deletion-upload-exclusions";
import { fetchDeletedKeepUrls } from "@integrations/server/keepDeletions";
import { createPreparedSyncPlanFixture, createSyncPlanEntryFixture } from "@test-utils/fixtures/sync-plan";

const fetchDeleted = jest.mocked(fetchDeletedKeepUrls);
const keepUrl = (id: string) => `https://keep.google.com/#NOTE/${id}`;
const body = (id: string, synced = true) =>
	`---\nGoogleKeepUrl: "${keepUrl(id)}"\n${synced ? 'KeepSidianLastSyncedDate: "2026-09-01T00:00:00.000Z"\n' : ""}---\nLocal text\n`;

function setup() {
	const files = new Map<string, TFile>();
	const contents = new Map<TFile, string>();
	const vault = {
		getConfig: jest.fn((_key: string): unknown => "local"),
		getMarkdownFiles: jest.fn(() => [...files.values()]),
		getRoot: jest.fn(() => loadedFolder("", files.values())),
		getAbstractFileByPath: jest.fn((path: string) => files.get(path) ??
			([...files.keys()].some((key) => key.startsWith(path + "/")) ? loadedFolder(path, files.values()) : null)),
		read: jest.fn(async (file: TFile) => contents.get(file) ?? ""),
		trash: jest.fn(),
		delete: jest.fn(),
	};
	const trashFile = jest.fn(async (file: TFile) => { files.delete(file.path); });
	const settings = { saveLocation: "Keep", email: "test@example.com", token: "token" };
	const cancel = jest.fn();
	const plugin = { app: { vault, fileManager: { trashFile } }, settings, throwIfSyncCancelled: cancel } as unknown as KeepSidianPlugin;
	const add = (path: string, content: string) => {
		const file = Object.assign(new TFile(), { path, basename: path.split("/").pop()!.replace(/\.md$/, ""), extension: path.split(".").pop() });
		files.set(path, file);
		contents.set(file, content);
		return file;
	};
	return { plugin, vault, trashFile, settings, files, contents, add, cancel };
}

beforeEach(() => {
	jest.clearAllMocks();
	jest.mocked(requireApiVersion).mockReset().mockReturnValue(true);
	fetchDeleted.mockReset().mockResolvedValue(new Set([keepUrl("one"), keepUrl("two")]));
});

it("plans only previously synced identities in scope; renamed notes still match", async () => {
	const { plugin, add, vault, settings } = setup();
	add("Keep/Nested/Renamed.md", body("one"));
	const attachment = add("Keep/Nested/Attachment.txt", body("one"));
	add("Keep/Active.md", body("active"));
	add("Keep/Never synced.md", body("two", false));
	add("Keep/Different title.md", "Unrelated local note");
	add("KeepOther/Outside.md", body("two"));
	add("Keep/.hidden/Hidden.md", body("two"));
	add("Keep/_KeepSidianLogs/Log.md", body("two"));
	add("Keep/Copy-conflict-123.md", body("two"));
	const plan = await buildDeletionPlan(plugin);
	expect(plan.entries).toHaveLength(1);
	expect(plan.entries[0]).toMatchObject({
		id: "delete:Keep/Nested/Renamed.md", path: "Keep/Nested/Renamed.md", action: "delete",
		selected: true, selectable: true, selectionLocked: false,
	});
	expect(plan.entries[0].meta?.detail).toContain("Attachments are retained");
	expect(plan.entries[0].meta?.detail).toContain("Permanent deletion is blocked");
	expect(vault.read).not.toHaveBeenCalledWith(attachment);
	expect(vault.getMarkdownFiles).not.toHaveBeenCalled();
	expect(vault.getRoot).not.toHaveBeenCalled();
	settings.saveLocation = "/Keep/Nested/";
	expect((await buildDeletionPlan(plugin)).entries).toEqual(plan.entries);
	expect(vault.getAbstractFileByPath).toHaveBeenCalledWith("Keep/Nested");
	settings.saveLocation = "/";
	expect((await buildDeletionPlan(plugin)).entries.map((entry) => entry.path).sort()).toEqual([
		"Keep/Nested/Renamed.md", "KeepOther/Outside.md",
	]);
	expect(vault.getRoot).toHaveBeenCalledTimes(1);
});

it("does not guess between duplicate local identities", async () => {
	const { plugin, add } = setup();
	add("Keep/First.md", body("one"));
	add("Keep/Second.md", body("one"));
	expect((await buildDeletionPlan(plugin)).entries).toEqual([]);
});

it("does not request deletion evidence for a vault with no previously synced notes", async () => {
	const { plugin, add } = setup();
	add("Keep/Unrelated.md", body("one", false));
	expect((await buildDeletionPlan(plugin)).entries).toEqual([]);
	expect(fetchDeleted).not.toHaveBeenCalled();
	plugin.settings.saveLocation = "Unavailable";
	expect((await buildDeletionPlan(plugin)).entries).toEqual([]);
	plugin.settings.saveLocation = "Keep/{note.year}";
	add("Keep/2024/Archived.md", body("two"));
	add("Keep/{note.year}/Literal.md", body("one"));
	expect((await buildDeletionPlan(plugin)).entries).toEqual([]);
	expect(logSync).toHaveBeenCalledWith(plugin, expect.stringContaining("Skipped local deletion review"));
	expect(fetchDeleted).not.toHaveBeenCalled();
});

it("uses the default note folder for blank membership settings and honors explicit root", () => {
	expect(deletionScope("")).toBe("KeepSidian");
	expect(deletionScope("  ")).toBe("KeepSidian");
	expect(deletionScope("/")).toBe("");
});

it.each([
	["/Keep: Notes", "Keep_ Notes"],
	["/Keep /Notes", "Keep/Notes"],
	["/google keep", "Google Keep"],
	["", "Google Keep"],
	["   ", "KeepSidian"],
])("keeps downloads available without broadening deletion scope for %j", async (configured, loaded) => {
	const { plugin, add, vault, settings } = setup();
	settings.saveLocation = configured;
	const inside = add(loaded + "/Matched.md", body("one"));
	add("Unrelated/Outside.md", body("two"));
	if (configured === "/google keep") {
		// A case-insensitive lookup can return the folder with its actual spelling.
		vault.getAbstractFileByPath.mockReturnValueOnce(loadedFolder(loaded, [inside]));
	}
	expect((await buildDeletionPlan(plugin)).entries).toEqual([]);
	expect(vault.getRoot).not.toHaveBeenCalled();
	expect(vault.read).not.toHaveBeenCalled();
	expect(fetchDeleted).not.toHaveBeenCalled();
	expect(logSync).toHaveBeenCalledWith(plugin, expect.stringContaining("Skipped local deletion review"));
});

it("does not infer deletion from an empty feed or from archive state", async () => {
	const { plugin, add } = setup();
	add("Keep/Archived.md", body("one").replace("---\nLocal", "GoogleKeepArchived: true\n---\nLocal"));
	fetchDeleted.mockResolvedValue(new Set());
	expect((await buildDeletionPlan(plugin)).entries).toEqual([]);
});

it.each(["local", "system"])("uses %s trash only for selected files after a fresh remote check", async (preference) => {
	const { plugin, add, vault, trashFile, files } = setup();
	vault.getConfig.mockReturnValue(preference);
	const first = add("Keep/One.md", body("one"));
	add("Keep/Two.md", body("two"));
	const prepared = await buildDeletionPlan(plugin);
	const callbacks = { onEntrySettled: jest.fn(), reportProgress: jest.fn() };
	await expect(executeReviewedDeletions(plugin, prepared, new Set([prepared.entries[0].id]), callbacks)).resolves.toBe(1);
	expect(fetchDeleted).toHaveBeenCalledTimes(2);
	expect(vault.getConfig).toHaveBeenCalledWith("trashOption");
	expect(trashFile).toHaveBeenCalledTimes(1);
	expect(trashFile).toHaveBeenCalledWith(first);
	expect(vault.trash).not.toHaveBeenCalled();
	expect(vault.delete).not.toHaveBeenCalled();
	expect(logSync).toHaveBeenCalledWith(plugin, "Deleted from Obsidian: Keep/One.md");
	expect(files.has("Keep/Two.md")).toBe(true);
	expect(callbacks.onEntrySettled).toHaveBeenCalledWith(prepared.entries[0].id, true);
	expect(callbacks.reportProgress).toHaveBeenCalledTimes(1);
});

it("does nothing for an unchecked deletion and offers it on the next review", async () => {
	const { plugin, add, vault, trashFile } = setup();
	add("Keep/One.md", body("one"));
	const prepared = await buildDeletionPlan(plugin);
	await expect(executeReviewedDeletions(plugin, prepared, new Set())).resolves.toBe(0);
	expect(fetchDeleted).toHaveBeenCalledTimes(1);
	expect(trashFile).not.toHaveBeenCalled();
	expect(vault.trash).not.toHaveBeenCalled();
	expect((await buildDeletionPlan(plugin)).entries).toHaveLength(1);
});

it("aborts the entire deletion preflight when a later selected file changed", async () => {
	const { plugin, add, vault, trashFile, contents } = setup();
	add("Keep/One.md", body("one"));
	const second = add("Keep/Two.md", body("two"));
	const prepared = await buildDeletionPlan(plugin);
	contents.set(second, body("two") + "Edit after review");
	await expect(executeReviewedDeletions(plugin, prepared, new Set(prepared.entries.map((entry) => entry.id)))).rejects.toThrow("changed or moved");
	expect(trashFile).not.toHaveBeenCalled();
	expect(vault.trash).not.toHaveBeenCalled();
});

it.each(["restored", "network", "account", "folder", "moved", "moved-during-read", "replaced", "canceled"])(
	"fails closed when the reviewed plan is no longer safe: %s",
	async (change) => {
		const { plugin, add, vault, trashFile, settings, files, cancel } = setup();
		const file = add("Keep/One.md", body("one"));
		const prepared = await buildDeletionPlan(plugin);
		if (change === "restored") fetchDeleted.mockResolvedValue(new Set());
		if (change === "network") fetchDeleted.mockRejectedValue(new Error("unavailable"));
		if (change === "account") settings.email = "another@example.com";
		if (change === "folder") settings.saveLocation = "Other";
		if (change === "moved") { files.delete(file.path); file.path = "Keep/Moved.md"; files.set(file.path, file); }
		if (change === "moved-during-read") {
			vault.read.mockResolvedValueOnce(body("one")).mockImplementationOnce(async () => {
				file.path = "Other/One.md";
				return body("one");
			});
		}
		if (change === "replaced") add(file.path, body("one"));
		if (change === "canceled") cancel.mockImplementation(() => { throw new Error("canceled"); });
		await expect(executeReviewedDeletions(plugin, prepared, new Set([prepared.entries[0].id]))).rejects.toThrow();
		expect(trashFile).not.toHaveBeenCalled();
		expect(vault.trash).not.toHaveBeenCalled();
	}
);

it.each(["none", "unknown", "missing", "unreadable", "changed"])("blocks the %s trash preference without a fallback", async (reason) => {
	const { plugin, add, vault, trashFile, files } = setup();
	add("Keep/One.md", body("one"));
	add("Keep/Two.md", body("two"));
	const prepared = await buildDeletionPlan(plugin);
	if (reason === "missing") Object.assign(vault, { getConfig: undefined });
	else if (reason === "unreadable") vault.getConfig.mockImplementation(() => { throw new Error("unavailable"); });
	else if (reason === "changed") trashFile.mockImplementationOnce(async (file) => {
		files.delete(file.path);
		vault.getConfig.mockReturnValue("none");
	});
	else vault.getConfig.mockReturnValue(reason);
	const selected = new Set(prepared.entries.map((entry) => entry.id));
	await expect(executeReviewedDeletions(plugin, prepared, selected)).rejects.toThrow("Choose system trash or vault trash");
	expect(trashFile).toHaveBeenCalledTimes(reason === "changed" ? 1 : 0);
	expect(files.has("Keep/Two.md")).toBe(true);
	expect(vault.trash).not.toHaveBeenCalled();
	expect(vault.delete).not.toHaveBeenCalled();
});

it.each(["read-only", "unavailable", "older host"])("refuses deletion without a vault fallback (%s)", async (reason) => {
	const { plugin, add, vault, trashFile, files } = setup();
	add("Keep/One.md", body("one"));
	const prepared = await buildDeletionPlan(plugin);
	const access = jest.fn(() => trashFile);
	if (reason === "older host") {
		jest.mocked(requireApiVersion).mockReturnValue(false);
		Object.defineProperty(plugin.app.fileManager, "trashFile", { get: access });
	} else if (reason === "unavailable") Object.assign(plugin.app.fileManager, { trashFile: undefined });
	else trashFile.mockRejectedValue(new Error(reason));
	const callbacks = { onEntrySettled: jest.fn(), reportProgress: jest.fn() };
	const message = reason === "read-only" ? reason : t("deletion.trashUnavailable");
	await expect(executeReviewedDeletions(plugin, prepared, new Set([prepared.entries[0].id]), callbacks)).rejects.toThrow(message);
	expect(requireApiVersion).toHaveBeenCalledWith("1.6.6");
	expect(access).not.toHaveBeenCalled();
	expect(trashFile).toHaveBeenCalledTimes(reason === "read-only" ? 1 : 0);
	expect(vault.trash).not.toHaveBeenCalled();
	expect(vault.delete).not.toHaveBeenCalled();
	expect(files.has("Keep/One.md")).toBe(true);
	expect(logSync).not.toHaveBeenCalled();
	expect(callbacks.onEntrySettled).toHaveBeenCalledWith(prepared.entries[0].id, false);
	expect(callbacks.reportProgress).not.toHaveBeenCalled();
});

it("excludes retained deletions after rename/refresh without renumbering other upload IDs", async () => {
	const { plugin, add } = setup();
	const file = add("Keep/One.md", body("one"));
	const prepared = await buildDeletionPlan(plugin);
	file.path = "Keep/Renamed.md";
	const plan = createPreparedSyncPlanFixture("two-way", "upload", [
		createSyncPlanEntryFixture("upload", "Upload", { id: "upload:0:Keep/Renamed.md", path: file.path }),
		createSyncPlanEntryFixture("upload", "Upload", { id: "upload:1:Keep/Other.md", path: "Keep/Other.md" }),
	]).plan;
	const filtered = excludeDeletionUploads(plan, prepared);
	expect(filtered.entries.map((entry) => entry.id)).toEqual(["upload:1:Keep/Other.md"]);
	expect(filtered).toMatchObject({ selectedCount: 1, actionableCount: 1, counts: { Upload: 1 } });
	expect(plan.entries).toHaveLength(2);
});
