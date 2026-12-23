import { ButtonStyle } from "discord.js";

import { EveryoneButton } from "../../types/button.types.ts";
import type { ButtonInteraction } from "../../types/interaction.types.ts";
import { ButtonUtils } from "../../utils/button.utils.ts";
import { CallNextUtils } from "../../utils/call-next.utils.ts";

// Everyone can press it, but it only works for the caller and admins
export class CancelCallButton extends EveryoneButton {
	static readonly ID = "cancel-call";

	customId = CancelCallButton.ID;
	label = "Cancel Call";
	style = ButtonStyle.Danger;

	async handle(inter: ButtonInteraction) {
		const { queue } = await ButtonUtils.getButtonContext(inter);

		await inter.respond(await CallNextUtils.cancelActiveCall(inter.store, queue, inter.member));
	}
}
