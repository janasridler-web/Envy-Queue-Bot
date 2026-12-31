import {
	ActionRowBuilder,
	bold,
	ButtonBuilder,
	type ButtonInteraction as DiscordButtonInteraction,
	ButtonStyle,
	channelMention,
	type Guild,
	type GuildMember,
	type GuildTextBasedChannel,
	type MessageCreateOptions,
	PermissionFlagsBits,
	type Snowflake,
	userMention,
} from "discord.js";
import { and, eq, isNotNull, lte } from "drizzle-orm";
import { groupBy, uniq } from "lodash-es";

import { db } from "../db/db.ts";
import { type DbQueue, type DbReadyCheck, MEMBER_TABLE, QUEUE_TABLE, READY_CHECK_TABLE } from "../db/schema.ts";
import { Store } from "../db/store.ts";
import { MemberRemovalReason, MissedType } from "../types/db.types.ts";
import { CallNextUtils } from "./call-next.utils.ts";
import { ClientUtils } from "./client.utils.ts";
import { HoldUtils } from "./hold.utils.ts";
import { MemberUtils } from "./member.utils.ts";
import { PersonLogUtils } from "./person-log.utils.ts";
import { StatisticsUtils } from "./statistics.utils.ts";
import { escapeMarkdown, queuesMention } from "./string.utils.ts";

const MINUTE_MS = 60_000n;

/**
 * Asks people who haven't used the bot for a while whether they're still waiting, and removes them if they don't answer.
 * Checks are sent by DM. If someone blocks DMs, theirs goes in the channel set with `/waitlist check-channel`,
 * or in the queue's channel if none is set or that person can't see it.
 */
export namespace ReadyCheckUtils {
	export const HERE_ID = "ready-here";
	export const LEAVE_ID = "ready-leave";

	/** Using the bot shows that someone is around, so it resets their timer. */
	export function markActive(store: Store, userId: Snowflake) {
		db.update(MEMBER_TABLE).set({ confirmedTime: BigInt(Date.now()) })
			.where(and(eq(MEMBER_TABLE.guildId, store.guild.id), eq(MEMBER_TABLE.userId, userId))).run();
		const check = claim(store.guild.id, userId);
		if (check) deleteCheckMessage(store, check).catch(() => null);
	}

	function claim(guildId: Snowflake, userId: Snowflake) {
		return db.delete(READY_CHECK_TABLE)
			.where(and(eq(READY_CHECK_TABLE.guildId, guildId), eq(READY_CHECK_TABLE.userId, userId)))
			.returning().get();
	}

	function getCheckedQueues(store: Store, userId: Snowflake): DbQueue[] {
		const queues = store.dbQueues();
		return store.dbMembers()
			.filter(member => member.userId === userId)
			.map(member => queues.get(member.queueId))
			.filter(queue => queue?.readyCheckMinutes);
	}

	/** Called on a timer. */
	export async function sendDueChecks() {
		const now = BigInt(Date.now());
		const rows = db.select({ member: MEMBER_TABLE, minutes: QUEUE_TABLE.readyCheckMinutes })
			.from(MEMBER_TABLE)
			.innerJoin(QUEUE_TABLE, eq(MEMBER_TABLE.queueId, QUEUE_TABLE.id))
			.where(isNotNull(QUEUE_TABLE.readyCheckMinutes)).all()
			.filter(({ member, minutes }) => (member.confirmedTime ?? member.joinTime) + minutes * MINUTE_MS <= now);

		for (const [guildId, due] of Object.entries(groupBy(rows, row => row.member.guildId))) {
			const guild = await ClientUtils.getGuild(guildId);
			if (!guild) continue;
			for (const userId of uniq(due.map(row => row.member.userId))) {
				await sendCheck(guild, userId);
			}
		}
	}

	async function sendCheck(guild: Guild, userId: Snowflake, attempt = 1n) {
		const store = new Store(guild);
		if (CallNextUtils.isBeingCalled(guild.id, userId) || HoldUtils.getHold(guild.id, userId)) return;
		const queues = getCheckedQueues(store, userId);
		if (!queues.length) return;

		const answerMinutes = queues.map(queue => queue.readyCheckAnswerMinutes).reduce((a, b) => (a > b ? a : b));
		const check = db.insert(READY_CHECK_TABLE)
			.values({ guildId: guild.id, userId, attempt, expiresAt: BigInt(Date.now()) + answerMinutes * MINUTE_MS })
			.onConflictDoNothing().returning().get();
		if (!check) return; // already waiting for an answer

		const channelId = getDisplayChannelId(store, queues);
		const where = channelId ? channelMention(channelId) : bold(escapeMarkdown(guild.name));
		const text = `still waiting for ${queuesMention(queues)} in ${where}?\n${describeChances(attempt, getAttempts(queues), check.expiresAt)}`;
		const components = [
			new ActionRowBuilder<ButtonBuilder>().addComponents(
				new ButtonBuilder().setCustomId(`${HERE_ID}:${guild.id}:${userId}`).setLabel("I'm here").setStyle(ButtonStyle.Success),
				new ButtonBuilder().setCustomId(`${LEAVE_ID}:${guild.id}:${userId}`).setLabel("Leave all queues").setStyle(ButtonStyle.Danger)
			),
		];

		try {
			const jsMember = await store.jsMember(userId);
			if (!jsMember) throw new Error(`Could not find member ${userId}`);
			let message;
			try {
				message = await jsMember.send({ content: `Are you ${text}`, components });
			}
			catch {
				// They block DMs
				message = await sendToFallback(store, jsMember, channelId, {
					content: `${userMention(userId)} ${text}`,
					components,
					allowedMentions: { parse: [], users: [userId] },
				});
			}
			const updated = db.update(READY_CHECK_TABLE)
				.set({ messageChannelId: message.channelId, messageId: message.id })
				.where(eq(READY_CHECK_TABLE.id, check.id)).returning().get();
			if (!updated) await message.delete().catch(() => null);
			const attempts = getAttempts(queues);
			PersonLogUtils.add(guild.id, userId, `Was sent an activity check${attempts > 1n ? ` (${attempt} of ${attempts})` : ""}`);
		}
		catch (error) {
			// Never remove someone who wasn't asked
			db.delete(READY_CHECK_TABLE).where(eq(READY_CHECK_TABLE.id, check.id)).run();
			console.error("Failed to send ready check:", error);
		}
	}

	/** Called on a timer. */
	export async function expireChecks() {
		const expired = db.select().from(READY_CHECK_TABLE).where(lte(READY_CHECK_TABLE.expiresAt, BigInt(Date.now()))).all();
		for (const { guildId, userId, id } of expired) {
			const guild = await ClientUtils.getGuild(guildId);
			if (!guild) continue;
			if (CallNextUtils.isBeingCalled(guildId, userId)) continue; // one question at a time
			const check = db.delete(READY_CHECK_TABLE).where(eq(READY_CHECK_TABLE.id, id)).returning().get();
			if (!check) continue; // answered in the meantime

			const store = new Store(guild);
			const queues = getCheckedQueues(store, userId);
			if (queues.length && check.attempt < getAttempts(queues)) {
				// Send the new one first, so pressing a button on the old one still counts
				await sendCheck(guild, userId, check.attempt + 1n);
				await deleteCheckMessage(store, check);
				continue;
			}
			await deleteCheckMessage(store, check);
			if (!queues.length) continue;

			await MemberUtils.deleteMembers({
				store,
				queues,
				reason: MemberRemovalReason.Kicked,
				by: { userId },
				force: true,
				quiet: true,
				skipPersonLog: true,
			});
			PersonLogUtils.add(guildId, userId, `Missed ${check.attempt > 1n ? `${check.attempt} activity checks` : "the activity check"} and was removed from ${queues.map(queue => queue.name).join(", ")}`);
			await StatisticsUtils.recordMissed(store, MissedType.ReadyCheck, userId, queues);
			const text = `didn't answer ${check.attempt > 1n ? `${check.attempt} ready checks in a row` : "the ready check"}, so you were removed from ${queuesMention(queues)}. You can join again any time.`;
			const jsMember = await store.jsMember(userId);
			await jsMember?.send(`You ${text}`).catch(async () => {
				await sendToFallback(store, jsMember, getDisplayChannelId(store, queues), {
					content: `${userMention(userId)} you ${text}`,
					allowedMentions: { parse: [] },
				}).catch(() => null);
			});
		}
	}

	function getAttempts(queues: DbQueue[]) {
		return queues.map(queue => queue.readyCheckAttempts).reduce((a, b) => (a > b ? a : b), 1n);
	}

	function describeChances(attempt: bigint, attempts: bigint, expiresAt: bigint) {
		const deadline = `<t:${expiresAt / 1000n}:R>`;
		if (attempts <= 1n) return `Answer ${deadline} or you'll be removed.`;
		if (attempt < attempts) return `Answer ${deadline}. This is check ${attempt} of ${attempts}, and you'll be removed if you miss all ${attempts}.`;
		return `This is your last chance (${attempt} of ${attempts}). Answer ${deadline} or you'll be removed.`;
	}

	/** Buttons on a check, pressed either in a DM or in the server. */
	export async function handleAnswer(inter: DiscordButtonInteraction) {
		const [action, guildId, userId] = inter.customId.split(":");
		if (inter.user.id !== userId) {
			await inter.reply({ content: "This check isn't for you.", ephemeral: true });
			return;
		}
		const guild = await ClientUtils.getGuild(guildId);
		if (!guild) return;
		const store = new Store(guild);
		const isWaiting = store.dbMembers().some(member => member.userId === userId);
		const content = !isWaiting ? "You're not in any queues any more."
			: action === HERE_ID ? "Thanks, you've kept your spot."
				: "You've left all your queues.";
		if (isWaiting && action === HERE_ID) PersonLogUtils.add(guildId, userId, "Answered the activity check");

		if (inter.guild) {
			await inter.reply({ content, ephemeral: true });
			markActive(store, userId); // also deletes the message
		}
		else {
			claim(guildId, userId);
			await inter.update({ content, components: [] });
			markActive(store, userId);
		}

		if (action === LEAVE_ID && isWaiting) {
			const queueIds = store.dbMembers().filter(member => member.userId === userId).map(member => member.queueId);
			await MemberUtils.deleteMembers({
				store,
				queues: store.dbQueues().filter(queue => queueIds.includes(queue.id)),
				reason: MemberRemovalReason.Left,
				by: { userId },
			});
		}
	}

	/** After a restart nobody could have answered, so give open checks their full time again. */
	export function extendChecksAfterRestart() {
		for (const check of db.select().from(READY_CHECK_TABLE).all()) {
			const queues = getCheckedQueues(new Store({ id: check.guildId } as any), check.userId);
			const minutes = queues.map(queue => queue.readyCheckAnswerMinutes).reduce((a, b) => (a > b ? a : b), 10n);
			db.update(READY_CHECK_TABLE).set({ expiresAt: BigInt(Date.now()) + minutes * MINUTE_MS })
				.where(eq(READY_CHECK_TABLE.id, check.id)).run();
		}
	}

	/** Tries the configured channel first, then the queue's own channel. */
	async function sendToFallback(store: Store, jsMember: GuildMember, queueChannelId: Snowflake, message: MessageCreateOptions) {
		const { readyCheckChannelId } = store.dbGuild();
		if (readyCheckChannelId) {
			try {
				const channel = await store.guild.channels.fetch(readyCheckChannelId) as GuildTextBasedChannel;
				if (channel?.permissionsFor(jsMember)?.has(PermissionFlagsBits.ViewChannel)) {
					return await channel.send(message);
				}
			}
			catch {
				// deleted, or the bot can't post there
			}
		}
		const channel = await store.jsChannel(queueChannelId) as GuildTextBasedChannel;
		return await channel.send(message);
	}

	function getDisplayChannelId(store: Store, queues: DbQueue[]) {
		return store.dbDisplays().find(display => queues.some(queue => queue.id === display.queueId))?.displayChannelId;
	}

	async function deleteCheckMessage(store: Store, check: DbReadyCheck) {
		if (!check.messageId) return;
		if (store.guild.channels.cache.has(check.messageChannelId)) {
			const channel = await store.jsChannel(check.messageChannelId) as GuildTextBasedChannel;
			await channel?.messages.delete(check.messageId).catch(() => null);
		}
		else {
			const jsMember = await store.jsMember(check.userId);
			const dm = await jsMember?.createDM().catch(() => null);
			await dm?.messages.delete(check.messageId).catch(() => null);
		}
	}
}
