import { ActionRowBuilder, type ModalActionRowComponentBuilder, ModalBuilder, TextInputBuilder, TextInputStyle } from "discord.js";

import type { DbQueue } from "../db/schema.ts";
import type { ModalInteraction } from "../types/interaction.types.ts";
import { HoldUtils } from "../utils/hold.utils.ts";
import { ModalUtils } from "../utils/modal.utils.ts";

export namespace HoldRequestModal {
	export const ID = "hold-request";

	const CHANNEL_FIELD_ID = "channel";

	export function getModal(queue: DbQueue) {
		const channelInput = new TextInputBuilder()
			.setCustomId(CHANNEL_FIELD_ID)
			.setLabel("Which channel are you in?")
			.setPlaceholder("Only shown to the person who answers")
			.setStyle(TextInputStyle.Short)
			.setMaxLength(50)
			.setRequired(true);

		return new ModalBuilder()
			.setCustomId(ModalUtils.encodeCustomId(ID, queue.id))
			.setTitle(`I need hold: ${queue.name}`.substring(0, 45))
			.addComponents(new ActionRowBuilder<ModalActionRowComponentBuilder>().addComponents(channelInput));
	}

	export async function handle(inter: ModalInteraction) {
		await inter.deferReply({ ephemeral: true });

		const { queueId } = ModalUtils.decodeCustomId(inter.customId);
		const queue = inter.store.dbQueues().get(queueId);
		const channel = inter.fields.getTextInputValue(CHANNEL_FIELD_ID).trim();
		if (!queue) {
			await inter.respond("This queue has been deleted.");
		}
		else if (!channel) {
			await inter.respond("Add the channel you're in.");
		}
		else {
			await HoldUtils.request(inter, queue, channel);
		}
	}
}
