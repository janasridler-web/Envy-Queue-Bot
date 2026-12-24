import { QUEUE_TABLE } from "../../db/schema.ts";
import { BooleanOption } from "../base-option.ts";

export class ScheduleDisplayToggleOption extends BooleanOption {
	static readonly ID = "schedule_display_toggle";
	id = ScheduleDisplayToggleOption.ID;
	defaultValue = QUEUE_TABLE.scheduleDisplayToggle.default;
}
