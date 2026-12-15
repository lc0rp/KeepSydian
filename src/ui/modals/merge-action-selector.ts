import { t } from "../../lang/ui";
import type { MergeAction, SyncPlan } from "@types";
import { MERGE_ACTION_OPTIONS, hasMergeCandidates, normalizeMergeAction } from "@features/keep/domain/merge-action";

/** The owner guards detached controls against changing a running or replaced plan. */
export function renderMergeActionSelector(
	container: HTMLElement,
	plan: SyncPlan,
	onChange: (action: MergeAction) => void,
	disabled = false
): HTMLSelectElement | null {
	if (!hasMergeCandidates(plan)) return null;

	// Reuse the shipped flex spacer and wrapping inline-control styles. A spacer
	// consumes the remaining chip-row width without a fixed desktop-only offset.
	container.createSpan({
		cls: ["keepsidian-sync-plan-merge-spacer", "keepsidian-support-spacer"],
		attr: { "aria-hidden": "true" },
	});
	const fragment = container.ownerDocument.adoptNode(createFragment());
	const label = fragment.createEl("label", {
		cls: ["keepsidian-sync-plan-merge-action", "keepsidian-support-links", "keepsidian-support-label"],
	});
	label.createSpan({ text: t("merge.caption") });
	const select = label.createEl("select", {
		attr: {
			"aria-label": t("merge.label"),
			"data-keepsidian-role": "merge-action",
		},
	});
	select.disabled = disabled;
	select.title = plan.stage === "upload"
		? t("merge.uploadHelp")
		: t("merge.downloadHelp");
	for (const option of MERGE_ACTION_OPTIONS) {
		const labelKey = ({
			"merge-save-conflicts": "merge.save",
			"merge-skip-conflicts": "merge.skipConflicts",
			"merge-overwrite-conflicts": "merge.overwriteConflicts",
			"overwrite-all": "merge.overwriteAll",
		} as const)[option.value];
		select.createEl("option", {
			attr: { value: option.value },
			text: t(labelKey),
		});
	}
	select.value = normalizeMergeAction(plan.mergeAction);
	// Native selects truncate long choices on narrow screens. Repeat the full
	// selected policy as wrapping text so save/skip/overwrite remain distinguishable.
	const selectedValue = label.createSpan({
		cls: "keepsidian-sync-plan-merge-value",
		attr: { "aria-hidden": "true" },
	});
	const updateSelectedValue = () => { selectedValue.textContent = select.selectedOptions[0]?.textContent ?? ""; };
	updateSelectedValue();
	select.addEventListener("change", () => {
		if (!select.disabled) {
			updateSelectedValue();
			onChange(normalizeMergeAction(select.value));
		}
	});
	container.appendChild(fragment);
	return select;
}
