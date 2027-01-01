import { FileUploadBuilder, LabelBuilder, ModalBuilder, StringSelectMenuBuilder, TextInputBuilder, TextInputStyle, UserSelectMenuBuilder } from "discord.js";

import type { BlacklistCategory } from "../types/db.types.ts";
import type { ModalInteraction } from "../types/interaction.types.ts";
import { GuildBlacklistUtils } from "../utils/guild-blacklist.utils.ts";

/** Discord allows 5 fields in a form, and all of them are used. One form for reporting a player, adding one without a report, and changing one. */
export namespace BlacklistModal {
	export const ID = "blacklist-form";
	export const APPROVE_ID = "blacklist-approve-form";
	export const DECLINE_ID = "blacklist-decline-form";

	const IGN_FIELD_ID = "ign";
	const REASON_FIELD_ID = "reason";
	const GUILD_FIELD_ID = "guild";
	const CATEGORIES_FIELD_ID = "categories";
	const USER_FIELD_ID = "user";
	const FILES_FIELD_ID = "files";
	const NOTE_FIELD_ID = "note";
	const MAX_FILES = 4;

	export interface Values {
		// "report", "add", or the id of the entry to change
		target: string;
		ign?: string;
		reason?: string;
		guildName?: string;
		categories?: BlacklistCategory[];
		userId?: string;
		files?: { url: string, name: string, contentType?: string }[];
	}

	export function getModal(values: Values) {
		const { target } = values;
		const isReport = target === "report";
		const text = (id: string, style: TextInputStyle, max: number, required: boolean, value?: string) => {
			const input = new TextInputBuilder().setCustomId(id).setStyle(style).setMaxLength(max).setRequired(required);
			if (value) input.setValue(value);
			return input;
		};
		const user = new UserSelectMenuBuilder().setCustomId(USER_FIELD_ID).setPlaceholder("Choose someone").setMinValues(0).setMaxValues(1).setRequired(false);
		if (values.userId) user.setDefaultUsers(values.userId);

		const modal = new ModalBuilder()
			.setCustomId(`${ID}:${target}`)
			.setTitle(isReport ? "Report a player" : target === "add" ? "Add to the blacklist" : "Change a blacklisted player")
			.addLabelComponents(
				new LabelBuilder().setLabel("Name in the game").setDescription("One character, spelled exactly like in the game")
					.setTextInputComponent(text(IGN_FIELD_ID, TextInputStyle.Short, 20, true, values.ign)),
				new LabelBuilder().setLabel("Guild").setDescription("The guild they're in. Leave blank if you don't know")
					.setTextInputComponent(text(GUILD_FIELD_ID, TextInputStyle.Short, GuildBlacklistUtils.MAX_GUILD, false, values.guildName)),
				...(isReport ? [] : [getCategoriesLabel(values.categories)]),
				new LabelBuilder().setLabel("What happened?").setDescription("What they did and when, with links to any videos")
					.setTextInputComponent(text(REASON_FIELD_ID, TextInputStyle.Paragraph, GuildBlacklistUtils.MAX_REASON, true, values.reason)),
				new LabelBuilder().setLabel(/^\d+$/.test(target) ? "Add a Discord account" : "Their Discord account").setDescription("Optional, if they're in this server")
					.setUserSelectMenuComponent(user)
			);
		if (isReport) {
			modal.addLabelComponents(new LabelBuilder().setLabel("Screenshots").setDescription(`Optional, up to ${MAX_FILES} pictures`)
				.setFileUploadComponent(new FileUploadBuilder().setCustomId(FILES_FIELD_ID).setMinValues(0).setMaxValues(MAX_FILES).setRequired(false)));
		}
		return modal;
	}

	function getCategoriesLabel(chosen: BlacklistCategory[] = []) {
		return new LabelBuilder().setLabel("Categories").setDescription("Choose everything that fits")
			.setStringSelectMenuComponent(new StringSelectMenuBuilder()
				.setCustomId(CATEGORIES_FIELD_ID)
				.setPlaceholder("Choose at least one")
				.setMinValues(1)
				.setMaxValues(GuildBlacklistUtils.CATEGORIES.length)
				.setRequired(true)
				.addOptions(GuildBlacklistUtils.CATEGORIES.map(([value, label]) => ({ value, label, default: chosen.includes(value) }))));
	}

	export function getApproveModal(reportId: bigint, ign: string) {
		return new ModalBuilder()
			.setCustomId(`${APPROVE_ID}:${reportId}`)
			.setTitle(`Blacklist ${ign}`)
			.addLabelComponents(getCategoriesLabel());
	}

	export function getDeclineModal(reportId: bigint) {
		return new ModalBuilder()
			.setCustomId(`${DECLINE_ID}:${reportId}`)
			.setTitle("Decline this report")
			.addLabelComponents(new LabelBuilder().setLabel("Why?").setDescription("Optional. The person who reported it will see this")
				.setTextInputComponent(new TextInputBuilder().setCustomId(NOTE_FIELD_ID).setStyle(TextInputStyle.Paragraph).setMaxLength(GuildBlacklistUtils.MAX_NOTE).setRequired(false)));
	}

	export async function handle(inter: ModalInteraction) {
		await inter.deferReply({ ephemeral: true });
		const target = inter.customId.split(":")[1];
		await GuildBlacklistUtils.submitForm(inter, {
			target,
			ign: inter.fields.getTextInputValue(IGN_FIELD_ID),
			reason: inter.fields.getTextInputValue(REASON_FIELD_ID),
			guildName: inter.fields.getTextInputValue(GUILD_FIELD_ID),
			categories: target === "report" ? [] : [...inter.fields.getStringSelectValues(CATEGORIES_FIELD_ID)] as BlacklistCategory[],
			userId: inter.fields.getSelectedUsers(USER_FIELD_ID)?.first()?.id,
			files: target === "report"
				? [...inter.fields.getUploadedFiles(FILES_FIELD_ID)?.values() ?? []].map(({ url, name, contentType }) => ({ url, name, contentType }))
				: [],
		});
	}

	export async function handleApproval(inter: ModalInteraction) {
		await inter.deferReply({ ephemeral: true });
		await GuildBlacklistUtils.submitApproval(inter, BigInt(inter.customId.split(":")[1]), [...inter.fields.getStringSelectValues(CATEGORIES_FIELD_ID)]);
	}

	export async function handleDecline(inter: ModalInteraction) {
		await inter.deferReply({ ephemeral: true });
		await GuildBlacklistUtils.submitDecline(inter, BigInt(inter.customId.split(":")[1]), inter.fields.getTextInputValue(NOTE_FIELD_ID));
	}
}
