import { createPreparedSyncPlanFixture, createSyncPlanEntryFixture } from "@test-utils/fixtures/sync-plan";
import { deletionReviewSummary, markDeletionConflict, retainUncheckedDeletions } from "../../../../src/ui/modals/deletion-review";

function uploadPlan() {
	return createPreparedSyncPlanFixture("push", "upload", ["a", "b"].map((id) => createSyncPlanEntryFixture("delete", "No longer in sync folder", {
		id: `upload-delete:${id}`, path: `Keep/${id}.md`, stage: "upload", mode: "push", selected: true, selectable: true, selectionLocked: false,
	}))).plan;
}

it("explains folder removals, selected counts, Keep Trash and preservation of moved-out files", () => {
	const plan = uploadPlan();
	plan.entries[1].selected = false;
	const summary = deletionReviewSummary(plan);
	expect(summary).toContain("Folder removals selected: 1 / 2");
	expect(summary).toContain("No longer in sync folder");
	expect(summary).toContain("local deletions and moves out");
	expect(summary).toContain("Google Keep Trash, never permanent deletion");
	expect(summary).toContain("Moved-out local files stay untouched");
	expect(summary).toContain("Uncheck a removal");
	expect(summary).not.toContain("deleted from Obsidian");
});

it("uses cancel guidance instead of offering a locked checkbox to non-supporters", () => {
	const plan = uploadPlan();
	for (const entry of plan.entries) entry.selectionLocked = true;
	expect(deletionReviewSummary(plan)).toContain("Existing supporter selection locks apply");
	expect(deletionReviewSummary(plan)).toContain("cancel this plan");
});

it("explains that local deletion requires recoverable trash and preserves attachments", () => {
	const plan = uploadPlan();
	plan.stage = "import";
	const summary = deletionReviewSummary(plan);
	expect(summary).toContain("Selected for deletion from Obsidian: 2");
	expect(summary).toContain("Only system trash or vault trash is allowed. Permanent deletion is blocked.");
	expect(summary).toContain("Uncheck any deletion to keep the local note");
	expect(summary).toContain("Attachments are retained");
});

it("does not silently reselect an unchecked removal during upload review refresh", () => {
	const previous = uploadPlan();
	previous.entries[0].selected = false;
	const refreshed = uploadPlan();
	refreshed.entries[0].selectionLocked = true;
	const retained = retainUncheckedDeletions(previous, refreshed);
	expect(retained.entries.map((entry) => entry.selected)).toEqual([false, true]);
	expect(retained.selectedCount).toBe(1);
	expect(retained.entries[0].selectionLocked).toBe(true);
	expect(refreshed.entries[0].selected).toBe(true);
});

it("exposes a late deletion conflict without changing its execution identity or handled-count inputs", () => {
	const entry = uploadPlan().entries[0];
	markDeletionConflict(entry);
	expect(entry).toMatchObject({ id: "upload-delete:a", action: "skipped-conflict", label: "Deletion conflict", selected: true, selectable: true });
	expect(entry.meta?.detail).toContain("This note was not trashed");
});
