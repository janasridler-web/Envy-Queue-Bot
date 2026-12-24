import type { Collection, Snowflake } from "discord.js";
import { compact, isEmpty, uniq } from "lodash-es";
import { schedule as cron, type ScheduledTask } from "node-cron";

import { db } from "../db/db.ts";
import { Queries } from "../db/queries.ts";
import { type DbQueue, type DbSchedule, type NewSchedule } from "../db/schema.ts";
import { Store } from "../db/store.ts";
import { DisplayUpdateType, MemberRemovalReason, ScheduleCommand } from "../types/db.types.ts";
import { type ArrayOrCollection, LOWER_TIMEZONES } from "../types/misc.types.ts";
import { ClientUtils } from "./client.utils.ts";
import { DisplayUtils } from "./display.utils.ts";
import { CustomError, InvalidCronError, ScheduleAlreadyExistsError, ScheduleNotFoundError } from "./error.utils.ts";
import { MemberUtils } from "./member.utils.ts";
import { map } from "./misc.utils.ts";
import { PriorityUtils } from "./priority.utils.ts";
import { QueueUtils } from "./queue.utils.ts";
import { findLastRun, normalizeScheduleCron } from "./schedule-cron.utils.ts";
import { isPrioritySchedule, resolveSchedulePriority } from "./schedule-priority.utils.ts";
import { mentionableMention, queueMention } from "./string.utils.ts";

export namespace ScheduleUtils {
	export function insertSchedules(store: Store, queues: ArrayOrCollection<bigint, DbQueue>, schedule: Omit<NewSchedule, "queueId">) {
		// validate
		validateCron(schedule.cron);
		validateTimezone(schedule.timezone);
		const target = validatePriority(schedule.command, schedule);

		// insert into db and start cron task
		const insertedSchedules = compact(
			map(queues, (queue) => {
				const insertedSchedule = store.insertSchedule({ queueId: queue.id, ...schedule, ...target });
				registerWithCronLibrary(insertedSchedule);
				return insertedSchedule;
			})
		);
		const updatedQueueIds = uniq(insertedSchedules.map(schedule => schedule.queueId));

		DisplayUtils.requestDisplaysUpdate({ store, queueIds: updatedQueueIds });

		return { insertedSchedules, updatedQueueIds };
	}

	export function updateSchedules(
		store: Store,
		schedules: Collection<bigint, DbSchedule>,
		update: Partial<DbSchedule> | ((schedule: DbSchedule) => Partial<DbSchedule>),
	) {
		// Re-read selected IDs so changes made while a select menu was open are not lost.
		// Validate and commit the full batch before replacing any cron tasks.
		let updatedSchedules: DbSchedule[];
		try {
			updatedSchedules = db.transaction(() => {
				const current = store.dbSchedules();
				const validated = schedules.map(selected => {
					const schedule = current.get(selected.id);
					if (!schedule) throw new ScheduleNotFoundError();
					const fields = typeof update === "function" ? update(schedule) : update;
					if (!Object.keys(fields).length) return;
					if ("cron" in fields) validateCron(fields.cron);
					if ("timezone" in fields) validateTimezone(fields.timezone);
					return { schedule, fields: { lastRunAt: BigInt(Date.now()), ...fields, ...validatePriority(fields.command ?? schedule.command, fields, schedule) } };
				});
				return compact(validated).map(({ schedule, fields }) => {
					const result = store.updateSchedule({ ...fields, id: schedule.id });
					if (!result) throw new ScheduleNotFoundError();
					return result;
				});
			});
		}
		catch (error) {
			if ((error as Error).message.includes("UNIQUE constraint failed")) throw new ScheduleAlreadyExistsError();
			throw error;
		}

		for (const schedule of updatedSchedules) {
			stopScheduleTask(schedule.id);
			registerWithCronLibrary(schedule);
		}
		const updatedQueueIds = uniq(updatedSchedules.map(schedule => schedule.queueId));
		DisplayUtils.requestDisplaysUpdate({ store, queueIds: updatedQueueIds });
		return { updatedSchedules, updatedQueueIds };
	}

	export function deleteSchedules(guildId: Snowflake, scheduleIds: bigint[], store?: Store) {
		if (store && store.guild.id !== guildId) throw new CustomError({ message: "Schedules must belong to this server." });
		const deletedSchedules = db.transaction(() => compact(uniq(scheduleIds).map(id =>
			store ? store.deleteSchedule({ id }) : Queries.deleteSchedule({ guildId, id })
		)));
		// Only stop tasks belonging to rows actually deleted in this server.
		for (const schedule of deletedSchedules) stopScheduleTask(schedule.id);
		const updatedQueueIds = uniq(deletedSchedules.map(schedule => schedule.queueId));
		if (store) DisplayUtils.requestDisplaysUpdate({ store, queueIds: updatedQueueIds });
		return { deletedSchedules, updatedQueueIds };
	}

	// ====================================================================
	//                           Schedule runner
	// ====================================================================

	const scheduleIdToScheduleTask = new Map<bigint, ScheduledTask>();

	function stopScheduleTask(id: bigint) {
		scheduleIdToScheduleTask.get(id)?.stop();
		scheduleIdToScheduleTask.delete(id);
	}

	function validatePriority(command: ScheduleCommand, input: Partial<DbSchedule>, previous?: DbSchedule) {
		try {
			return resolveSchedulePriority(command, input, previous);
		}
		catch (error) {
			throw new CustomError({ message: (error as Error).message });
		}
	}

	export function validateCron(cron: string) {
		try {
			normalizeScheduleCron(cron);
		}
		catch {
			throw new InvalidCronError();
		}
	}

	export function validateTimezone(timezone: string) {
		if (!isEmpty(timezone) && !LOWER_TIMEZONES.includes(timezone)) {
			throw new Error("Invalid timezone");
		}
	}

	export function loadSchedules() {
		const dbSchedules = Queries.selectAllSchedules();
		console.time(`Loaded ${dbSchedules.length} schedules`);
		dbSchedules.forEach(sch => registerWithCronLibrary(sch));
		console.timeEnd(`Loaded ${dbSchedules.length} schedules`);
	}

	/**
	 * Applies priority changes that were due while the bot was offline.
	 * Only the latest one counts for each queue and target, so "add" then "remove" ends up removed.
	 */
	export async function catchUpPriority() {
		const now = Date.now();
		const latest = new Map<string, { schedule: DbSchedule, time: number, missed: boolean }>();
		for (const schedule of Queries.selectAllSchedules()) {
			if (!isPrioritySchedule(schedule.command) || schedule.lastRunAt === null) continue;
			const lastRun = Number(schedule.lastRunAt);
			const missedAt = findLastRun(schedule.cron, schedule.timezone ?? process.env.DEFAULT_SCHEDULE_TIMEZONE, lastRun, now);
			const time = missedAt ?? lastRun;
			const key = `${schedule.queueId}:${schedule.subjectId}`;
			if (!latest.has(key) || time > latest.get(key).time) {
				latest.set(key, { schedule, time, missed: missedAt !== undefined });
			}
		}
		for (const { schedule, missed } of latest.values()) {
			if (!missed) continue;
			try {
				await executeScheduledCommand(schedule.guildId, schedule.id);
			}
			catch (e) {
				console.error(`Failed to catch up on schedule ${schedule.id} (${schedule.command}):`, (e as Error).message);
			}
		}
	}

	function registerWithCronLibrary(schedule: DbSchedule) {
		scheduleIdToScheduleTask.set(
			schedule.id,
			cron(normalizeScheduleCron(schedule.cron), async () => {
				try {
					await executeScheduledCommand(schedule.guildId, schedule.id);
				}
				catch (e) {
					console.error(`Failed to execute schedule ${schedule.id} (${schedule.command}):`, (e as Error).message);
				}
			}, { timezone: schedule.timezone ?? process.env.DEFAULT_SCHEDULE_TIMEZONE })
		);
	}

	// Shared entry point used by cron and offline integration tests.
	export async function executeScheduledCommand(guildId: Snowflake, scheduleId: bigint) {
		const context = await getScheduleContext(guildId, scheduleId) as { store: Store, queue: DbQueue, schedule: DbSchedule };
		if (!context) return;
		const { store, queue, schedule } = context;
		if (isPrioritySchedule(schedule.command)) {
			store.updateSchedule({ id: schedule.id, lastRunAt: BigInt(Date.now()) });
		}

		switch (schedule.command) {
			case ScheduleCommand.Clear:
				await MemberUtils.deleteMembers({
					store,
					queues: [queue],
					reason: MemberRemovalReason.Kicked,
					messageChannelId: schedule.messageChannelId,
					by: { count: 9999 },
					force: true,
				});
				break;
			case ScheduleCommand.Pull:
				await MemberUtils.deleteMembers({
					store,
					queues: [queue],
					reason: MemberRemovalReason.Pulled,
					messageChannelId: schedule.messageChannelId,
				});
				break;
			case ScheduleCommand.Show:
				DisplayUtils.requestDisplayUpdate({
					store,
					queueId: queue.id,
					opts: { updateTypeOverride: DisplayUpdateType.Replace },
				});
				break;
			case ScheduleCommand.Shuffle:
				await MemberUtils.shuffleMembers(store, queue, schedule.messageChannelId);
				break;
			case ScheduleCommand.Lock:
				await QueueUtils.updateQueues(store, [queue], { ...queue, lockToggle: true });
				break;
			case ScheduleCommand.Unlock:
				await QueueUtils.updateQueues(store, [queue], { ...queue, lockToggle: false });
				break;
			case ScheduleCommand.PrioritizeAdd:
			case ScheduleCommand.PrioritizeRemove: {
				const target = validatePriority(schedule.command, {}, schedule);
				const add = schedule.command === ScheduleCommand.PrioritizeAdd;
				const changed = await PriorityUtils.applyScheduledPriority(store, queue, target, add, schedule.reason);
				if (changed && schedule.messageChannelId) {
					const channel = await store.jsChannel(schedule.messageChannelId);
					if (channel?.isSendable()) {
						await channel.send({
							content: `${add ? "Prioritized" : "Un-prioritized"} ${mentionableMention(target)} in the ${queueMention(queue)} queue.${add ? ` Priority order: ${target.priorityOrder}.` : ""}`,
							allowedMentions: { parse: [] },
						});
					}
				}
				break;
			}
		}
	}

	async function getScheduleContext(guildId: Snowflake, scheduleId: bigint) {
		const schedule = Queries.selectSchedule({ id: scheduleId });
		if (!schedule) {
			stopScheduleTask(scheduleId);
			return;
		}
		if (schedule.guildId !== guildId) return;
		const queue = Queries.selectQueue({ guildId: schedule.guildId, id: schedule.queueId });
		if (!queue) return;
		const guild = await ClientUtils.getGuild(schedule.guildId);
		if (!guild) return;
		const store = new Store(guild);
		return { store, queue, schedule };
	}
}
