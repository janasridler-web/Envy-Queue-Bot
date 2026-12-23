import {
	ActionRowBuilder,
	bold,
	ButtonBuilder,
	ButtonStyle,
	type Snowflake,
	userMention,
	UserSelectMenuBuilder,
	type UserSelectMenuInteraction,
} from "discord.js";
import { and, desc, eq, gt, lte } from "drizzle-orm";
import { uniq } from "lodash-es";

import { db } from "../db/db.ts";
import { HOLD_TABLE, MEMBER_TABLE } from "../db/schema.ts";
import { Store } from "../db/store.ts";
import type { ButtonInteraction } from "../types/interaction.types.ts";
import { CallNextUtils } from "./call-next.utils.ts";
import { ClientUtils } from "./client.utils.ts";
import { DisplayUtils } from "./display.utils.ts";
import { ReadyCheckUtils } from "./ready-check.utils.ts";

const MINUTE_MS = 60_000n;
const DAY_MS = 24n * 60n * MINUTE_MS;

/**
 * "Holding for someone": the member keeps their place but is skipped by Call Next while they cover for another player.
 * To limit abuse, holds are short, limited per day, shown on the display, and can't be started to dodge a call.
 */
export namespace HoldUtils {
	export const SELECT_ID = "hold-cover";
	export const END_ID = "hold-end";

	export function getHold(guildId: Snowflake, userId: Snowflake) {
		return db.select().from(HOLD_TABLE).where(and(
			eq(HOLD_TABLE.guildId, guildId),
			eq(HOLD_TABLE.userId, userId),
			eq(HOLD_TABLE.active, true)
		)).get();
	}

	export function getRecentHolds(guildId: Snowflake, days: bigint) {
		return db.select().from(HOLD_TABLE)
			.where(and(eq(HOLD_TABLE.guildId, guildId), gt(HOLD_TABLE.startedAt, BigInt(Date.now()) - days * DAY_MS)))
			.orderBy(desc(HOLD_TABLE.startedAt)).all();
	}

	function countToday(guildId: Snowflake, userId: Snowflake) {
		return BigInt(getRecentHolds(guildId, 1n).filter(hold => hold.userId === userId).length);
	}

	function findProblem(store: Store, userId: Snowflake): string | undefined {
		const { holdsPerDay } = store.dbGuild();
		if (!holdsPerDay) return "Holds are turned off.";
		if (!store.dbMembers().some(member => member.userId === userId)) return "You aren't in a queue, so there's nothing to hold.";
		if (CallNextUtils.isBeingCalled(store.guild.id, userId)) return "You've been called, so you can't start a hold now. Answer the call first.";
		if (countToday(store.guild.id, userId) >= holdsPerDay) return `You've used all ${holdsPerDay} of your holds for the last 24 hours.`;
	}

	export async function handleButton(inter: ButtonInteraction) {
		const store = inter.store;
		const hold = getHold(store.guild.id, inter.user.id);
		if (hold) {
			await inter.respond(describe(hold.coveredUserId, hold.endsAt) as any);
			return;
		}
		const problem = findProblem(store, inter.user.id);
		if (problem) {
			await inter.respond(problem);
			return;
		}
		const { holdMinutes, holdsPerDay } = store.dbGuild();
		await inter.respond({
			content:
				"Who are you holding a spot for?\n" +
				`You'll keep your place but won't be called for up to ${holdMinutes} minutes. Their name shows on the queue. ` +
				`You have ${holdsPerDay - countToday(store.guild.id, inter.user.id)} left for the last 24 hours.`,
			components: [
				new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(
					new UserSelectMenuBuilder().setCustomId(SELECT_ID).setPlaceholder("Choose the person")
				),
			],
		});
	}

	export async function handleSelect(inter: UserSelectMenuInteraction) {
		const store = new Store(inter.guild);
		const covered = inter.users.first();
		const problem =
			(getHold(store.guild.id, inter.user.id) && "You're already holding for someone.") ||
			findProblem(store, inter.user.id) ||
			(covered.id === inter.user.id && "You can't hold for yourself.") ||
			(covered.bot && "You can't hold for a bot.") ||
			(isCovered(store.guild.id, covered.id) && "Someone is already holding for that person.");
		if (problem) {
			await inter.reply({ content: problem, ephemeral: true });
			return;
		}

		const now = BigInt(Date.now());
		const hold = db.insert(HOLD_TABLE).values({
			guildId: store.guild.id,
			userId: inter.user.id,
			coveredUserId: covered.id,
			startedAt: now,
			endsAt: now + store.dbGuild().holdMinutes * MINUTE_MS,
		}).returning().get();

		await inter.update(describe(hold.coveredUserId, hold.endsAt));
		ReadyCheckUtils.markActive(store, inter.user.id);
		updateDisplays(store, inter.user.id);
	}

	export async function handleEnd(inter: ButtonInteraction) {
		endHold(inter.store, inter.user.id);
		await inter.update({ content: "Hold ended. You can be called again.", components: [] });
	}

	export function endHold(store: Store, userId: Snowflake) {
		const ended = db.update(HOLD_TABLE).set({ active: false }).where(and(
			eq(HOLD_TABLE.guildId, store.guild.id),
			eq(HOLD_TABLE.userId, userId),
			eq(HOLD_TABLE.active, true)
		)).returning().all();
		if (ended.length) updateDisplays(store, userId);
		return ended.length > 0;
	}

	/** Called on a timer. A hold that runs out makes the person due for a ready check, to confirm they're back. */
	export async function expireHolds() {
		const expired = db.select().from(HOLD_TABLE)
			.where(and(eq(HOLD_TABLE.active, true), lte(HOLD_TABLE.endsAt, BigInt(Date.now())))).all();
		for (const hold of expired) {
			db.update(HOLD_TABLE).set({ active: false }).where(eq(HOLD_TABLE.id, hold.id)).run();
			db.update(MEMBER_TABLE).set({ confirmedTime: 0n })
				.where(and(eq(MEMBER_TABLE.guildId, hold.guildId), eq(MEMBER_TABLE.userId, hold.userId))).run();
			const guild = await ClientUtils.getGuild(hold.guildId);
			if (guild) updateDisplays(new Store(guild), hold.userId);
		}
		db.delete(HOLD_TABLE).where(and(eq(HOLD_TABLE.active, false), lte(HOLD_TABLE.startedAt, BigInt(Date.now()) - 30n * DAY_MS))).run();
	}

	function isCovered(guildId: Snowflake, coveredUserId: Snowflake) {
		return Boolean(db.select().from(HOLD_TABLE).where(and(
			eq(HOLD_TABLE.guildId, guildId),
			eq(HOLD_TABLE.coveredUserId, coveredUserId),
			eq(HOLD_TABLE.active, true)
		)).get());
	}

	function updateDisplays(store: Store, userId: Snowflake) {
		const queueIds = uniq(store.dbMembers().filter(member => member.userId === userId).map(member => member.queueId));
		DisplayUtils.requestDisplaysUpdate({ store: new Store(store.guild), queueIds });
	}

	function describe(coveredUserId: Snowflake, endsAt: bigint) {
		return {
			content: `You're holding for ${userMention(coveredUserId)}. It ends ${bold(`<t:${endsAt / 1000n}:R>`)}.`,
			components: [
				new ActionRowBuilder<ButtonBuilder>().addComponents(
					new ButtonBuilder().setCustomId(END_ID).setLabel("I'm free now").setStyle(ButtonStyle.Success)
				),
			],
		};
	}
}
