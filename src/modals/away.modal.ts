import { LabelBuilder, ModalBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle } from "discord.js";

import { AwayActivity } from "../types/db.types.ts";
import type { ModalInteraction } from "../types/interaction.types.ts";
import { AwayUtils } from "../utils/away.utils.ts";

export namespace AwayModal {
	export const ID = "away-form";

	const START_FIELD_ID = "start";
	const BACK_FIELD_ID = "back";
	const ACTIVITY_FIELD_ID = "activity";

	export interface Values {
		// set when changing an existing entry
		id?: bigint;
		start?: string;
		back?: string;
		activity?: AwayActivity;
	}

	export function getModal(values: Values = {}) {
		const text = (id: string, label: string, description: string, value?: string) => {
			const input = new TextInputBuilder()
				.setCustomId(id).setStyle(TextInputStyle.Short).setMaxLength(30).setRequired(true).setPlaceholder("28 Dec or 2026-12-28");
			if (value) input.setValue(value);
			return new LabelBuilder().setLabel(label).setDescription(description).setTextInputComponent(input);
		};
		const option = (value: AwayActivity, label: string, description: string) =>
			({ value, label, description, default: values.activity === value });

		return new ModalBuilder()
			.setCustomId(`${ID}:${values.id ?? "new"}`)
			.setTitle(values.id ? "Change your time away" : "Going away?")
			.addLabelComponents(
				text(START_FIELD_ID, "When are you leaving?", "The first day you'll be away", values.start),
				text(BACK_FIELD_ID, "When will you be back?", "The first day you'll be around again", values.back),
				new LabelBuilder()
					.setLabel("How active will you be?")
					.setStringSelectMenuComponent(new StringSelectMenuBuilder()
						.setCustomId(ACTIVITY_FIELD_ID)
						.setPlaceholder("Choose one")
						.setRequired(true)
						.addOptions(
							option(AwayActivity.Limited, "Limited", "Around now and then"),
							option(AwayActivity.Unavailable, "Unavailable", "Not around at all")
						))
			);
	}

	export async function handle(inter: ModalInteraction) {
		await inter.deferReply({ ephemeral: true });
		const id = inter.customId.split(":")[1];
		await AwayUtils.submit(inter, {
			id: id === "new" ? undefined : BigInt(id),
			start: inter.fields.getTextInputValue(START_FIELD_ID),
			back: inter.fields.getTextInputValue(BACK_FIELD_ID),
			activity: inter.fields.getStringSelectValues(ACTIVITY_FIELD_ID)[0] as AwayActivity,
		});
	}
}
