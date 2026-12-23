import cronstrue from "cronstrue";
import { type Collection } from "discord.js";
import { lowerFirst } from "lodash-es";

import type { DbSchedule } from "../../db/schema.ts";
import type { UIOption } from "../../types/handler.types.ts";
import type { AutocompleteInteraction, SlashInteraction } from "../../types/interaction.types.ts";
import { ScheduleNotFoundError } from "../../utils/error.utils.ts";
import { type AutoCompleteOptions, CustomOption } from "../base-option.ts";

export class ScheduleOption extends CustomOption {
	static readonly ID = "schedule";
	id = ScheduleOption.ID;

	getAutocompletions = ScheduleOption.getAutocompletions;

	// force return type to be DbSchedule
	get(inter: AutocompleteInteraction | SlashInteraction) {
		return super.get(inter) as Promise<DbSchedule>;
	}

	protected async getUncached(inter: AutocompleteInteraction | SlashInteraction) {
		const inputString = inter.options.getString(ScheduleOption.ID);
		if (!inputString) return;

		const queues = await inter.parser.getScopedQueues();
		const schedules = inter.parser.getScopedSchedules(queues);

		return ScheduleOption.findSchedule(schedules, inputString);
	}

	static findSchedule(schedules: Collection<bigint, DbSchedule>, idString: string): DbSchedule {
		let schedule: DbSchedule | undefined;
		try {
			schedule = schedules.get(BigInt(idString));
		}
		catch {
			schedule = null;
		}
		if (schedule) {
			return schedule;
		}
		else {
			throw new ScheduleNotFoundError();
		}
	}

	static async getAutocompletions(options: AutoCompleteOptions): Promise<UIOption[]> {
		const { inter } = options;
		const queues = await inter.parser.getScopedQueues();
		const schedules = inter.parser.getScopedSchedules(queues);

		const suggestions: UIOption[] = [];
		for (const schedule of schedules.values()) {
			suggestions.push({
				name: ScheduleOption.label(inter, schedule, queues.get(schedule.queueId)?.name),
				value: schedule.id.toString(),
			});
		}
		return suggestions;
	}

	static label(inter: AutocompleteInteraction | SlashInteraction, schedule: DbSchedule, queueName?: string) {
		const scope = queueName ? `${queueName} queue` : "All queues";
		const cron = lowerFirst(cronstrue.toString(schedule.cron));
		const timezone = schedule.timezone ? ` (${schedule.timezone})` : "";
		const reason = schedule.reason ? ` - ${schedule.reason}` : "";
		const targetName = schedule.isRole
			? inter.guild.roles.cache.get(schedule.subjectId)?.name
			: inter.guild.members.cache.get(schedule.subjectId)?.displayName;
		const target = schedule.subjectId ? ` ${schedule.isRole ? "role" : "user"}: ${(targetName ?? schedule.subjectId).slice(0, 25)}` : "";
		return `#${schedule.id} ${schedule.command}${target} · ${scope.slice(0, 25)} · ${cron}${timezone}${reason}`.slice(0, 100);
	}
}
