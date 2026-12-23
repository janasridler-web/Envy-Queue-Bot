import { Collection } from "discord.js";

import { MAX_SELECT_MENU_OPTIONS } from "../../types/handler.types.ts";
import type { DbSchedule } from "../../db/schema.ts";
import type { AutocompleteInteraction, SlashInteraction } from "../../types/interaction.types.ts";
import { CHOICE_ALL, CHOICE_SOME } from "../../types/parsing.types.ts";
import { ScheduleNotFoundError } from "../../utils/error.utils.ts";
import { SelectMenuTransactor } from "../../utils/message-utils/select-menu-transactor.ts";
import { CustomOption } from "../base-option.ts";
import { ScheduleOption } from "./schedule.option.ts";

export class SchedulesOption extends CustomOption {
	static readonly ID = "schedules";
	id = SchedulesOption.ID;
	extraChoices = [CHOICE_ALL, CHOICE_SOME];

	getAutocompletions = ScheduleOption.getAutocompletions;

	// force return type to be Collection<bigint, DbSchedule>
	get(inter: AutocompleteInteraction | SlashInteraction) {
		return super.get(inter) as Promise<Collection<bigint, DbSchedule>>;
	}

	protected async getUncached(inter: AutocompleteInteraction | SlashInteraction) {
		const inputString = inter.options.getString(SchedulesOption.ID);
		if (!inputString) return;

		const queues = await inter.parser.getScopedQueues();
		const schedules = inter.parser.getScopedSchedules(queues);

		switch (inputString) {
			case CHOICE_ALL.value:
				return schedules;
			case CHOICE_SOME.value:
				return await this.getViaSelectMenu(inter as SlashInteraction, schedules);
			default:
				const schedule = ScheduleOption.findSchedule(schedules, inputString);
				return schedule ? new Collection([[schedule.id, schedule]]) : null;
		}
	}

	protected async getViaSelectMenu(inter: SlashInteraction, schedules: Collection<bigint, DbSchedule>): Promise<Collection<bigint, DbSchedule>> {
		// build menu
		const label = SchedulesOption.ID;
		const queues = inter.store.dbQueues();
		if (!schedules.size) throw new ScheduleNotFoundError();
		const options = schedules.map(schedule => ({
			name: ScheduleOption.label(inter, schedule, queues.get(schedule.queueId)?.name),
			value: schedule.id.toString(),
		})).slice(0, MAX_SELECT_MENU_OPTIONS);
		if (schedules.size > MAX_SELECT_MENU_OPTIONS) {
			await inter.respond(`Showing the first ${MAX_SELECT_MENU_OPTIONS} schedules. For other schedules, search by ID or use ALL.`);
		}

		// send and receive
		const selectMenuTransactor = new SelectMenuTransactor(inter);
		const result = await selectMenuTransactor.sendAndReceive(label, options);
		if (!result) return;

		// parse result
		const scheduleIds = result.map(id => BigInt(id));
		const selectedSchedules = schedules.filter(schedule => scheduleIds.includes(schedule.id));

		// write result
		await selectMenuTransactor.updateWithResult(label, `Selected ${selectedSchedules.map(schedule => ScheduleOption.label(inter, schedule, queues.get(schedule.queueId)?.name)).join(", ")}.`);

		return selectedSchedules;
	}
}
