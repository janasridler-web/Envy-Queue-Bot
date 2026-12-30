import {
	ActionRowBuilder,
	bold,
	ButtonBuilder,
	ButtonStyle,
	EmbedBuilder,
	type GuildTextBasedChannel,
	type InteractionReplyOptions,
	type Snowflake,
	type User,
	userMention,
} from "discord.js";
import { and, asc, eq, gt, lte } from "drizzle-orm";

import { db } from "../db/db.ts";
import { AWAY_TABLE, type DbAway, GUILD_TABLE } from "../db/schema.ts";
import type { Store } from "../db/store.ts";
import { AwayModal } from "../modals/away.modal.ts";
import { AwayActivity } from "../types/db.types.ts";
import type { ButtonInteraction, ModalInteraction, SlashInteraction } from "../types/interaction.types.ts";
import { AdminUtils } from "./admin.utils.ts";
import { AwayDateUtils } from "./away-date.utils.ts";
import { PersonLogUtils } from "./person-log.utils.ts";
import { escapeMarkdown } from "./string.utils.ts";

const MAX_ENTRIES = 5; // one row of buttons each
const MAX_DAYS = 366;
const KEEP_DAYS = 90; // how long finished entries stay for admins

/** Tracks when people will be away for a while. It has nothing to do with queues. */
export namespace AwayUtils {
	export const OPEN_ID = "away-open";
	export const MINE_ID = "away-mine";
	export const RETRY_ID = "away-retry";
	export const EDIT_ID = "away-edit";
	export const CANCEL_ID = "away-cancel";
	export const DAY_ID = "away-day";

	// What someone typed when the form had a mistake, so they don't have to start again
	const drafts = new Map<string, AwayModal.Values>();
	const draftKey = (inter: { guildId: string, user: User }) => `${inter.guildId}:${inter.user.id}`;

	// ====================================================================
	//                              Storage
	// ====================================================================

	/** Entries that aren't over yet. The person is back on `backDate`, so that day doesn't count. */
	function getOpen(guildId: Snowflake, userId: Snowflake) {
		return db.select().from(AWAY_TABLE)
			.where(and(eq(AWAY_TABLE.guildId, guildId), eq(AWAY_TABLE.userId, userId), gt(AWAY_TABLE.backDate, AwayDateUtils.today())))
			.orderBy(asc(AWAY_TABLE.startDate)).all();
	}

	export function getAll(guildId: Snowflake, userId: Snowflake) {
		return db.select().from(AWAY_TABLE)
			.where(and(eq(AWAY_TABLE.guildId, guildId), eq(AWAY_TABLE.userId, userId)))
			.orderBy(asc(AWAY_TABLE.startDate)).all();
	}

	function getOnDay(guildId: Snowflake, date: string) {
		return db.select().from(AWAY_TABLE)
			.where(and(eq(AWAY_TABLE.guildId, guildId), lte(AWAY_TABLE.startDate, date), gt(AWAY_TABLE.backDate, date)))
			.orderBy(asc(AWAY_TABLE.backDate), asc(AWAY_TABLE.username)).all();
	}

	function getOwn(inter: ButtonInteraction | ModalInteraction, id: bigint) {
		return db.select().from(AWAY_TABLE)
			.where(and(eq(AWAY_TABLE.id, id), eq(AWAY_TABLE.guildId, inter.guildId), eq(AWAY_TABLE.userId, inter.user.id))).get();
	}

	// ====================================================================
	//                              The form
	// ====================================================================

	export async function openForm(inter: ButtonInteraction | SlashInteraction) {
		await inter.showModal(AwayModal.getModal());
	}

	export async function reopenForm(inter: ButtonInteraction) {
		await inter.showModal(AwayModal.getModal(drafts.get(draftKey(inter))));
	}

	export async function editForm(inter: ButtonInteraction, id: bigint) {
		const away = getOwn(inter, id);
		if (!away) {
			await inter.respond({ content: "This has already been cancelled.", ephemeral: true });
			return;
		}
		await inter.showModal(AwayModal.getModal({ id, start: away.startDate, back: away.backDate, activity: away.activity }));
	}

	export async function submit(inter: ModalInteraction, values: AwayModal.Values) {
		let start: string, back: string;
		try {
			[start, back] = validate(inter, values);
		}
		catch (error) {
			drafts.set(draftKey(inter), values);
			await inter.respond({
				content: `${(error as Error).message} Nothing was saved.`,
				components: [row(button(RETRY_ID, "Fix it", ButtonStyle.Primary))],
				allowedMentions: { parse: [] },
			});
			return;
		}
		drafts.delete(draftKey(inter));

		inter.store.dbGuild(); // make sure the row exists
		const saved = {
			guildId: inter.guildId,
			userId: inter.user.id,
			username: inter.user.username,
			startDate: start,
			backDate: back,
			activity: values.activity,
		};
		if (values.id) db.update(AWAY_TABLE).set(saved).where(eq(AWAY_TABLE.id, values.id)).run();
		else db.insert(AWAY_TABLE).values(saved).run();
		PersonLogUtils.add(inter.guildId, inter.user.id, `${values.id ? "Changed" : "Added"} an absence: ${AwayDateUtils.format(start)}, back ${AwayDateUtils.format(back)}`);
		db.delete(AWAY_TABLE).where(lte(AWAY_TABLE.backDate, AwayDateUtils.addDays(AwayDateUtils.today(), -KEEP_DAYS))).run();

		await inter.respond(
			`${values.id ? "Updated" : "Saved"}. You're away from ${describeDates(start, back)}, with ${bold(describeActivity(values.activity).toLowerCase())} activity.\n` +
			"Admins can see this. To change or cancel it, use `/away list`."
		);
	}

	/** @returns the first day away and the first day back */
	function validate(inter: ModalInteraction, values: AwayModal.Values): [string, string] {
		if (values.id && !getOwn(inter, values.id)) throw new Error("The time away you were changing has been cancelled.");
		const today = AwayDateUtils.today();
		// People also fill this in after they've left, so a recent date means this year, not next year
		const start = AwayDateUtils.parse(values.start, AwayDateUtils.addDays(today, -60));
		const back = AwayDateUtils.parse(values.back, start);

		if (back <= start) throw new Error(`You'd be back on ${AwayDateUtils.format(back)}, which isn't after you leave on ${AwayDateUtils.format(start)}.`);
		if (back <= today) throw new Error(`That time away is already over. You'd have been back on ${AwayDateUtils.format(back)}.`);
		if (AwayDateUtils.daysBetween(start, back) > MAX_DAYS) throw new Error(`${AwayDateUtils.format(start)} to ${AwayDateUtils.format(back)} is more than a year. Check the dates.`);

		const others = getOpen(inter.guildId, inter.user.id).filter(away => away.id !== values.id);
		const overlap = others.find(away => away.startDate < back && start < away.backDate);
		if (overlap) throw new Error(`You've already said you're away from ${describeDates(overlap.startDate, overlap.backDate)}. Change that one with \`/away list\` instead.`);
		if (others.length >= MAX_ENTRIES) throw new Error(`You can have up to ${MAX_ENTRIES} at a time. Cancel one with \`/away list\` first.`);
		return [start, back];
	}

	// ====================================================================
	//                           Someone's own list
	// ====================================================================

	export function getMine(guildId: Snowflake, userId: Snowflake) {
		const open = getOpen(guildId, userId).slice(0, MAX_ENTRIES);
		if (!open.length) return { content: "You have no time away saved.", components: [row(button(OPEN_ID, "Add time away", ButtonStyle.Primary))] };
		return {
			content: `${bold("Your time away")}\n${open.map((away, index) => `${index + 1}. ${describe(away)}`).join("\n")}`,
			components: open.map((away, index) => row(
				button(`${EDIT_ID}:${away.id}`, `Change ${index + 1}`, ButtonStyle.Primary),
				button(`${CANCEL_ID}:${away.id}`, `Cancel ${index + 1}`, ButtonStyle.Danger)
			)),
		};
	}

	export async function cancel(inter: ButtonInteraction, id: bigint) {
		const away = getOwn(inter, id);
		if (away) {
			db.delete(AWAY_TABLE).where(eq(AWAY_TABLE.id, id)).run();
			PersonLogUtils.add(inter.guildId, inter.user.id, `Cancelled an absence: ${AwayDateUtils.format(away.startDate)}, back ${AwayDateUtils.format(away.backDate)}`);
		}
		const mine = getMine(inter.guildId, inter.user.id);
		await inter.update({ ...mine, content: `${away ? `Cancelled ${describeDates(away.startDate, away.backDate)}.` : "This was already cancelled."}\n\n${mine.content}` });
	}

	// ====================================================================
	//                               Admins
	// ====================================================================

	export function getPersonReport(guildId: Snowflake, user: User): InteractionReplyOptions {
		const today = AwayDateUtils.today();
		const entries = getAll(guildId, user.id);
		const section = (title: string, list: DbAway[]) => (list.length ? [`${bold(title)}\n${list.map(away => `- ${describe(away)}`).join("\n")}`] : []);
		const sections = [
			...section("Away now", entries.filter(away => away.startDate <= today && away.backDate > today)),
			...section("Coming up", entries.filter(away => away.startDate > today)),
			...section(`Last ${KEEP_DAYS} days`, entries.filter(away => away.backDate <= today).reverse()),
		];
		return {
			embeds: [new EmbedBuilder()
				.setTitle(`Time away: ${user.username}`)
				.setDescription(`${userMention(user.id)}\n\n${sections.join("\n\n") || "Nothing saved."}`.substring(0, 4096))],
		};
	}

	export function getDayReport(guildId: Snowflake, date: string) {
		const entries = getOnDay(guildId, date);
		const section = (activity: AwayActivity) => {
			const list = entries.filter(away => away.activity === activity);
			if (!list.length) return [];
			const lines = [`${bold(describeActivity(activity))} (${list.length})`];
			for (const [index, away] of list.entries()) {
				const line = `- ${userMention(away.userId)} (${escapeMarkdown(away.username)}), back ${AwayDateUtils.format(away.backDate)}`;
				if (lines.join("\n").length + line.length > 1900) {
					lines.push(`- and ${list.length - index} more`);
					break;
				}
				lines.push(line);
			}
			return [lines.join("\n")];
		};
		return {
			embeds: [new EmbedBuilder()
				.setTitle(`Away on ${AwayDateUtils.format(date)}`)
				.setDescription([...section(AwayActivity.Unavailable), ...section(AwayActivity.Limited)].join("\n\n") || "Nobody has said they're away.")],
			components: [row(
				button(`${DAY_ID}:${AwayDateUtils.addDays(date, -1)}`, "Previous day", ButtonStyle.Secondary),
				button(`${DAY_ID}:${AwayDateUtils.addDays(date, 1)}`, "Next day", ButtonStyle.Secondary)
			)],
		};
	}

	export async function changeDay(inter: ButtonInteraction, date: string) {
		AdminUtils.verifyIsAdmin(inter.store, inter.member); // they may have lost access since
		await inter.update(getDayReport(inter.guildId, date));
	}

	/** Posts the form's button in a channel, and removes the old one. */
	export async function setChannel(store: Store, channel?: GuildTextBasedChannel) {
		const { awayChannelId, awayMessageId } = store.dbGuild();
		const message = await channel?.send({
			embeds: [new EmbedBuilder()
				.setTitle("Going away for a while?")
				.setDescription("Let us know when you're leaving, when you'll be back, and how active you'll be. Only you and the admins can see what you enter.")],
			components: [row(
				button(OPEN_ID, "Add time away", ButtonStyle.Primary),
				button(MINE_ID, "See or change mine", ButtonStyle.Secondary)
			)],
		});
		db.update(GUILD_TABLE).set({ awayChannelId: channel?.id ?? null, awayMessageId: message?.id ?? null })
			.where(eq(GUILD_TABLE.guildId, store.guild.id)).run();
		if (awayMessageId) {
			const old = await store.guild.channels.fetch(awayChannelId).catch(() => null) as GuildTextBasedChannel;
			await old?.messages.delete(awayMessageId).catch(() => null);
		}
	}

	// ====================================================================
	//                               Helpers
	// ====================================================================

	function describe(away: DbAway) {
		return `${describeDates(away.startDate, away.backDate)} (${describeActivity(away.activity).toLowerCase()})`;
	}

	function describeDates(start: string, back: string) {
		return `${bold(AwayDateUtils.format(start))}, back ${bold(AwayDateUtils.format(back))}`;
	}

	function describeActivity(activity: AwayActivity) {
		return activity === AwayActivity.Limited ? "Limited" : "Unavailable";
	}

	function button(customId: string, label: string, style: ButtonStyle) {
		return new ButtonBuilder().setCustomId(customId).setLabel(label).setStyle(style);
	}

	function row(...buttons: ButtonBuilder[]) {
		return new ActionRowBuilder<ButtonBuilder>().addComponents(buttons);
	}
}
