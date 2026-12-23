import type { DbSchedule } from "../db/schema.ts";
import { ScheduleCommand } from "../types/db.types.ts";

export const DEFAULT_SCHEDULE_PRIORITY_ORDER = 5n;

type Target = Pick<DbSchedule, "subjectId" | "isRole" | "priorityOrder">;
type Previous = Pick<DbSchedule, "command" | keyof Target>;

export function isPrioritySchedule(command: ScheduleCommand) {
	return command === ScheduleCommand.PrioritizeAdd || command === ScheduleCommand.PrioritizeRemove;
}

// Resolve the complete target before saving. Keep old schedules compatible and discard
// priority-only fields when changing a schedule to a non-priority command.
export function resolveSchedulePriority(command: ScheduleCommand, input: Partial<Target>, previous?: Previous): Target {
	if (!isPrioritySchedule(command)) {
		if (input.subjectId || input.priorityOrder != null) {
			throw new Error("mentionable and priority_order are only available for scheduled prioritize actions.");
		}
		return { subjectId: "", isRole: false, priorityOrder: null };
	}

	const subjectId = input.subjectId || previous?.subjectId;
	const isRole = input.subjectId ? input.isRole : previous?.isRole;
	if (!subjectId || !/^\d{17,20}$/.test(subjectId) || typeof isRole !== "boolean") {
		throw new Error("Select a mentionable (a Discord user or role) for the scheduled prioritize action.");
	}

	if (command === ScheduleCommand.PrioritizeRemove) {
		if (input.priorityOrder != null) {
			throw new Error("priority_order only applies to prioritize_add, not prioritize_remove.");
		}
		return { subjectId, isRole, priorityOrder: null };
	}

	return {
		subjectId,
		isRole,
		priorityOrder: input.priorityOrder ?? (previous?.command === ScheduleCommand.PrioritizeAdd ? previous.priorityOrder : null) ?? DEFAULT_SCHEDULE_PRIORITY_ORDER,
	};
}
