import { channelMention, type GuildTextBasedChannel, PermissionFlagsBits, roleMention, SlashCommandBuilder } from "discord.js";

import { WaitlistChannelOption, WaitlistRoleOption, WaitlistTextOption } from "../../options/options/waitlist.options.ts";
import { EveryoneCommand } from "../../types/command.types.ts";
import type { SlashInteraction } from "../../types/interaction.types.ts";
import { CustomError } from "../../utils/error.utils.ts";
import { GuildBlacklistUtils } from "../../utils/guild-blacklist.utils.ts";

/** Not an AdminCommand, because the people who review reports don't have to be bot admins. Each part checks who's using it. */
export class GuildBlacklistCommand extends EveryoneCommand {
	static readonly ID = "guild-blacklist";
	deferResponse = false; // /guild-blacklist add opens a form

	guild_blacklist_list = GuildBlacklistCommand.guild_blacklist_list;
	guild_blacklist_find = GuildBlacklistCommand.guild_blacklist_find;
	guild_blacklist_add = GuildBlacklistCommand.guild_blacklist_add;
	guild_blacklist_setup = GuildBlacklistCommand.guild_blacklist_setup;

	data = new SlashCommandBuilder()
		.setName(GuildBlacklistCommand.ID)
		.setDescription("Players who can't use any queue, by their name in the game")
		.addSubcommand(subcommand => subcommand.setName("list").setDescription("See everyone on the blacklist"))
		.addSubcommand(subcommand => {
			subcommand.setName("find").setDescription("Look up, change or remove a player");
			Object.values(GuildBlacklistCommand.FIND_OPTIONS).forEach(option => option.addToCommand(subcommand));
			return subcommand;
		})
		.addSubcommand(subcommand => subcommand.setName("add").setDescription("Add a player without a report"))
		.addSubcommand(subcommand => {
			subcommand.setName("setup").setDescription("Choose who reviews reports and where (server administrators only)");
			Object.values(GuildBlacklistCommand.SETUP_OPTIONS).forEach(option => option.addToCommand(subcommand));
			return subcommand;
		});

	// ====================================================================
	//                       /guild-blacklist list
	// ====================================================================

	static async guild_blacklist_list(inter: SlashInteraction) {
		GuildBlacklistUtils.verifyCanView(inter.store, inter.member);
		await inter.respond({ ...GuildBlacklistUtils.getListView(inter.guildId, 0), ephemeral: true });
	}

	// ====================================================================
	//                       /guild-blacklist find
	// ====================================================================

	static readonly FIND_OPTIONS = {
		name: new WaitlistTextOption({ id: "name", required: true, description: "Their name in the game" }),
	};

	static async guild_blacklist_find(inter: SlashInteraction) {
		GuildBlacklistUtils.verifyCanView(inter.store, inter.member);
		await inter.respond({ ...GuildBlacklistUtils.getFindView(inter.store, inter.member, GuildBlacklistCommand.FIND_OPTIONS.name.get(inter)), ephemeral: true });
	}

	// ====================================================================
	//                       /guild-blacklist add
	// ====================================================================

	static async guild_blacklist_add(inter: SlashInteraction) {
		await GuildBlacklistUtils.openAddForm(inter);
	}

	// ====================================================================
	//                       /guild-blacklist setup
	// ====================================================================

	static readonly SETUP_OPTIONS = {
		role: new WaitlistRoleOption({ id: "role", required: true, description: "Role that approves and declines reports" }),
		reviewChannel: new WaitlistChannelOption({ id: "review_channel", required: true, description: "Private channel where reports are sent" }),
		formChannel: new WaitlistChannelOption({ id: "form_channel", description: "Channel for the Report a player button. Leave blank to only use /report" }),
	};

	static async guild_blacklist_setup(inter: SlashInteraction) {
		if (!GuildBlacklistUtils.canSetUp(inter.member)) {
			throw new CustomError({ message: "Only people with the Administrator permission can choose who reviews reports", log: false });
		}
		await inter.deferReply({ ephemeral: true });
		const role = GuildBlacklistCommand.SETUP_OPTIONS.role.get(inter);
		const selected = [GuildBlacklistCommand.SETUP_OPTIONS.reviewChannel.get(inter), GuildBlacklistCommand.SETUP_OPTIONS.formChannel.get(inter)];
		const me = await inter.guild.members.fetchMe();
		const channels: GuildTextBasedChannel[] = [];
		for (const choice of selected) {
			const channel = choice && await inter.store.guild.channels.fetch(choice.id).catch(() => null) as GuildTextBasedChannel;
			const needed = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.AttachFiles];
			if (choice && !channel?.permissionsFor(me)?.has(needed)) {
				await inter.respond(`I can't post in ${channelMention(choice.id)}. Give me View Channel, Send Messages, Embed Links and Attach Files there, then try again.`);
				return;
			}
			channels.push(channel);
		}
		const [reviewChannel, formChannel] = channels;
		await GuildBlacklistUtils.setUp(inter.store, { roleId: role.id, reviewChannelId: reviewChannel.id, formChannel: formChannel ?? null });

		const isPublic = reviewChannel.permissionsFor(inter.guildId)?.has(PermissionFlagsBits.ViewChannel);
		await inter.respond({
			content: [
				`Reports go to ${channelMention(reviewChannel.id)}, and ${roleMention(role.id)} can approve or decline them.`,
				formChannel ? `The report button is in ${channelMention(formChannel.id)}.` : "There's no report button, but everyone can use `/report`.",
				isPublic && `⚠️ Everyone can see ${channelMention(reviewChannel.id)}, so everyone can read the reports. Make it private in the channel's settings.`,
			].filter(Boolean).join("\n"),
			allowedMentions: { parse: [] },
		}, true);
	}
}
